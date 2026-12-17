import { query, mutation, internalQuery } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { requireAdmin, getCurrentUser } from "./lib";
import { enqueueEmail, STAGGER_MS } from "./outbox";
import { tpl } from "./emails";

// TYMCZASOWE: diagnostyka — pełny wykaz zgłoszeń (do weryfikacji, czy coś zniknęło).
export const debugRecent = internalQuery({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("enrollments").order("desc").take(3000);
    const byStatus: Record<string, number> = {};
    for (const e of all) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    const rows = all.map((e) => ({
      name: e.name,
      email: e.email,
      phone: e.phone ?? "",
      status: e.status,
      whenMs: e._creationTime,
    }));
    return { total: all.length, byStatus, rows };
  },
});

// Czy nabór jest aktualnie otwarty (publiczne — front pokazuje/ukrywa formularz).
export const recruitmentStatus = query({
  args: {},
  handler: async (ctx) => {
    const settings = (await ctx.db.query("siteSettings").take(1))[0];
    return {
      open: settings?.recruitmentOpen ?? false,
      info: settings?.recruitmentInfo ?? null,
      opensAt: settings?.recruitmentOpensAt ?? null,
      closesAt: settings?.recruitmentClosesAt ?? null,
    };
  },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Wysłanie zgłoszenia naboru (publiczne, działa też bez konta).
export const submit = mutation({
  args: {
    name: v.string(),
    email: v.string(),
    phone: v.optional(v.string()),
    childAge: v.optional(v.string()),
    levelId: v.optional(v.id("levels")),
    isContinuing: v.boolean(),
    note: v.optional(v.string()),
    consent: v.boolean(), // zgoda RODO
    hp: v.optional(v.string()), // honeypot — wypełniony tylko przez boty
  },
  handler: async (ctx, args) => {
    // Honeypot: jeśli ukryte pole jest wypełnione, udajemy sukces bez zapisu.
    if (args.hp && args.hp.trim() !== "") return null;

    const settings = (await ctx.db.query("siteSettings").take(1))[0];
    if (!settings?.recruitmentOpen) {
      throw new ConvexError("Nabór jest obecnie zamknięty.");
    }
    if (!args.consent) {
      throw new ConvexError("Wymagana jest zgoda na przetwarzanie danych.");
    }

    const name = args.name.trim();
    const email = args.email.trim().toLowerCase(); // jednolicie małymi literami (łatwiejsze dopasowanie do konta)
    if (!name) throw new ConvexError("Podaj imię i nazwisko dziecka.");
    if (!EMAIL_RE.test(email)) throw new ConvexError("Podaj poprawny adres e-mail.");

    // Blokada duplikatów: identyczne oczekujące zgłoszenie (ten sam e-mail + dziecko).
    const sameEmail = await ctx.db
      .query("enrollments")
      .withIndex("by_email", (q) => q.eq("email", email))
      .take(50);
    if (
      sameEmail.some(
        (d) => d.status === "pending" && d.name.trim().toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new ConvexError("To zgłoszenie już do nas trafiło — czeka na rozpatrzenie.");
    }

    let levelLabel: string | undefined;
    if (args.levelId) {
      const level = await ctx.db.get("levels", args.levelId);
      levelLabel = level?.name;
    }

    const userId = await getAuthUserId(ctx); // null jeśli niezalogowany

    const id = await ctx.db.insert("enrollments", {
      name,
      email,
      phone: args.phone,
      childAge: args.childAge,
      levelId: args.levelId,
      levelLabel,
      isContinuing: args.isContinuing,
      note: args.note,
      userId: userId ?? undefined,
      consentAt: Date.now(),
      status: "pending",
    });

    // Maile idą przez skrzynkę nadawczą (zapis + ponawianie). Rozsunięte w czasie, żeby nie trafić w limit Resend.
    const adminEmail = settings?.contactEmail;
    if (adminEmail) {
      await enqueueEmail(ctx, {
        to: adminEmail,
        kind: "adminNew",
        enrollmentId: id,
        childName: name,
        content: tpl.adminNewEnrollment({ childName: name, levelLabel: levelLabel ?? null, parentEmail: email, parentPhone: args.phone ?? null, isContinuing: args.isContinuing }),
      });
    }
    // Potwierdzenie otrzymania zgłoszenia dla rodzica.
    await enqueueEmail(ctx, {
      to: email,
      kind: "received",
      enrollmentId: id,
      childName: name,
      content: tpl.participantReceived({ childName: name }),
      delayMs: STAGGER_MS,
    });

    return id;
  },
});

// Zgłoszenia zalogowanego rodzica (panel /konto) — wg OPUBLIKOWANEGO stanu.
export const myEnrollments = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const rows = await ctx.db
      .query("enrollments")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(20);
    return await Promise.all(
      rows.map(async (e) => {
        // Rodzic widzi tylko to, co opublikowane (status, grupa).
        const status = e.publishedStatus ?? "pending";
        const group = e.publishedGroupId
          ? await ctx.db.get("groups", e.publishedGroupId)
          : null;
        return {
          _id: e._id,
          name: e.name,
          status,
          levelLabel: e.levelLabel ?? null,
          isContinuing: e.isContinuing,
          assignedGroupName: group?.name ?? null,
          decisionNote:
            status === "rejected" || status === "approved"
              ? e.decisionNote ?? null
              : null,
          createdAt: e._creationTime,
        };
      }),
    );
  },
});

// Powiązanie zgłoszeń (wysłanych bez konta) z kontem o tym samym e-mailu.
// Wołane po zalogowaniu i po potwierdzeniu adresu e-mail. Tylko spina userId — bez osobnej tabeli przydziałów.
export const linkMine = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    // Bez potwierdzonego adresu ktoś obcy mógłby założyć konto na e-mail rodzica i zobaczyć dane dziecka.
    if (!user || !user.email || !user.emailVerificationTime) return 0;
    const email = user.email.trim().toLowerCase();
    // Zawsze porównujemy bez względu na wielkość liter i spacje — rodzic mógł wpisać
    // e-mail inaczej przy każdym dziecku (np. „Kowalska@…" przy drugim zgłoszeniu).
    const all = (await ctx.db.query("enrollments").take(3000)).filter(
      (e) => e.email.trim().toLowerCase() === email,
    );
    let linked = 0;
    for (const e of all) {
      if (!e.userId) {
        await ctx.db.patch("enrollments", e._id, { userId: user._id });
        linked++;
      }
    }
    return linked;
  },
});

// Admin: lista zgłoszeń. Kontynuujący sortowani wyżej, potem wg daty.
export const list = query({
  args: {
    status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("approved"),
        v.literal("rejected"),
        v.literal("reserve"),
        v.literal("resigned"),
      ),
    ),
  },
  handler: async (ctx, { status }) => {
    await requireAdmin(ctx);
    const rows = status
      ? await ctx.db
          .query("enrollments")
          .withIndex("by_status", (q) => q.eq("status", status))
          .take(500)
      : await ctx.db.query("enrollments").order("desc").take(500);

    const enriched = await Promise.all(
      rows.map(async (e) => {
        const group = e.assignedGroupId
          ? await ctx.db.get("groups", e.assignedGroupId)
          : null;
        // Czy stan roboczy = stan opublikowany (informacyjnie w panelu).
        const isPublished =
          (e.publishedStatus ?? "pending") === e.status &&
          (e.publishedGroupId ?? null) === (e.assignedGroupId ?? null);
        // Ostatni mail do rodziny (pomijamy powiadomienia dla admina) — widać, czy doszedł.
        const mails = await ctx.db
          .query("emailOutbox")
          .withIndex("by_enrollment", (q) => q.eq("enrollmentId", e._id))
          .order("desc")
          .take(6);
        const last = mails.find((m) => m.kind !== "adminNew");
        return {
          ...e,
          assignedGroupName: group?.name ?? null,
          isPublished,
          lastMail: last
            ? { kind: last.kind, status: last.status, at: last.sentAt ?? last._creationTime, error: last.lastError ?? null }
            : null,
        };
      }),
    );

    // Kontynuujący (true) przed nowymi, dalej rosnąco wg czasu zgłoszenia.
    enriched.sort((a, b) => {
      if (a.isContinuing !== b.isContinuing) return a.isContinuing ? -1 : 1;
      return a._creationTime - b._creationTime;
    });
    return enriched;
  },
});

// Admin: liczba oczekujących (do oznaczeń w panelu).
export const pendingCount = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const pending = await ctx.db
      .query("enrollments")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .take(500);
    return pending.length;
  },
});

// Admin: decyzja o zgłoszeniu (akceptacja z wyborem grupy / odrzucenie).
// NIE wysyła maili — powiadomienia idą dopiero przy publikacji zmian.
export const decide = mutation({
  args: {
    id: v.id("enrollments"),
    approve: v.boolean(),
    assignedGroupId: v.optional(v.id("groups")),
    decisionNote: v.optional(v.string()),
  },
  handler: async (ctx, { id, approve, assignedGroupId, decisionNote }) => {
    await requireAdmin(ctx);
    const enrollment = await ctx.db.get("enrollments", id);
    if (!enrollment) throw new ConvexError("Nie znaleziono zgłoszenia.");

    if (approve) {
      if (!assignedGroupId) {
        throw new ConvexError("Przy akceptacji wybierz grupę.");
      }
      const group = await ctx.db.get("groups", assignedGroupId);
      if (!group) throw new ConvexError("Nie znaleziono grupy.");

      // Kontrola limitu miejsc grupy — liczymy zatwierdzone zgłoszenia w grupie.
      const inGroup = await ctx.db
        .query("enrollments")
        .withIndex("by_assigned_group", (q) =>
          q.eq("assignedGroupId", assignedGroupId),
        )
        .collect();
      const taken = inGroup.filter(
        (x) => x.status === "approved" && x._id !== id,
      ).length;
      if (taken >= group.capacity) {
        throw new ConvexError("Brak wolnych miejsc w wybranej grupie.");
      }

      await ctx.db.patch("enrollments", id, {
        status: "approved",
        assignedGroupId,
        decisionNote,
      });
    } else {
      await ctx.db.patch("enrollments", id, {
        status: "rejected",
        assignedGroupId: undefined,
        decisionNote,
      });
    }

    return true;
  },
});

// Admin: umieszczenie zgłoszenia na liście rezerwowej (brak miejsc).
// NIE wysyła maila — grzecznościowe powiadomienie idzie przy publikacji zmian.
export const reserve = mutation({
  args: { id: v.id("enrollments"), decisionNote: v.optional(v.string()) },
  handler: async (ctx, { id, decisionNote }) => {
    await requireAdmin(ctx);
    const e = await ctx.db.get("enrollments", id);
    if (!e) throw new ConvexError("Nie znaleziono zgłoszenia.");
    await ctx.db.patch("enrollments", id, {
      status: "reserve",
      assignedGroupId: undefined,
      decisionNote,
    });
    return true;
  },
});

// Admin: rezygnacja z zajęć — zwalnia miejsce w grupie, historia zostaje (zakładka „Rezygnacje").
// Rodzic zobaczy „zajęcia zakończone" po publikacji; mail z potwierdzeniem opcjonalny (przy publikacji).
export const resign = mutation({
  args: { id: v.id("enrollments"), note: v.optional(v.string()) },
  handler: async (ctx, { id, note }) => {
    await requireAdmin(ctx);
    const e = await ctx.db.get("enrollments", id);
    if (!e) throw new ConvexError("Nie znaleziono zgłoszenia.");
    await ctx.db.patch("enrollments", id, {
      status: "resigned",
      assignedGroupId: undefined,
      resignedAt: Date.now(),
      decisionNote: note?.trim() ? note.trim() : e.decisionNote,
    });
    return true;
  },
});

// Admin: przeniesienie przyjętego dziecka do innej grupy (z kontrolą limitu miejsc).
// Po publikacji rodzic dostaje „Zmiana grafiku zajęć" z nową grupą i terminami.
export const changeGroup = mutation({
  args: { id: v.id("enrollments"), groupId: v.id("groups") },
  handler: async (ctx, { id, groupId }) => {
    await requireAdmin(ctx);
    const e = await ctx.db.get("enrollments", id);
    if (!e) throw new ConvexError("Nie znaleziono zgłoszenia.");
    if (e.status !== "approved") throw new ConvexError("Grupę można zmienić tylko przyjętemu dziecku.");
    if (e.assignedGroupId === groupId) return true;
    const group = await ctx.db.get("groups", groupId);
    if (!group) throw new ConvexError("Nie znaleziono grupy.");
    const inGroup = await ctx.db
      .query("enrollments")
      .withIndex("by_assigned_group", (q) => q.eq("assignedGroupId", groupId))
      .collect();
    const taken = inGroup.filter((x) => x.status === "approved" && x._id !== id).length;
    if (taken >= group.capacity) throw new ConvexError(`Grupa „${group.name}" jest pełna (${taken}/${group.capacity}).`);
    await ctx.db.patch("enrollments", id, { assignedGroupId: groupId });
    return true;
  },
});

// Admin: cofnięcie do "oczekuje" (zdjęcie przydziału grupy).
export const unassign = mutation({
  args: { id: v.id("enrollments") },
  handler: async (ctx, { id }) => {
    await requireAdmin(ctx);
    const e = await ctx.db.get("enrollments", id);
    if (!e) return;
    await ctx.db.patch("enrollments", id, {
      status: "pending",
      assignedGroupId: undefined,
      resignedAt: undefined, // także „przywrócenie" po rezygnacji
    });
  },
});

export const remove = mutation({
  args: { id: v.id("enrollments") },
  handler: async (ctx, { id }) => {
    await requireAdmin(ctx);
    await ctx.db.delete("enrollments", id);
  },
});
