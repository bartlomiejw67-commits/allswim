import { internalMutation, internalQuery, QueryCtx } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import { getStaffMember, isSecuritySetUp } from "./lib";
import { logAudit } from "./audit";
import { clearAllLimits, deleteAllFactors, deleteAllSessions } from "./security";

// Zarządzanie dostępem do finansów — TYLKO z CLI (właściciel projektu Convex).
// Każde polecenie wymaga powodu i trafia do rejestru, który widzi Ola.

async function byEmail(ctx: QueryCtx, email: string) {
  const user = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email.trim().toLowerCase())).unique();
  if (!user) throw new ConvexError("Nie ma konta o tym adresie.");
  return user;
}

// npx convex run staff:grant '{"email":"...","role":"owner","reason":"..."}'
export const grant = internalMutation({
  args: { email: v.string(), role: v.union(v.literal("owner"), v.literal("operator")), reason: v.string() },
  handler: async (ctx, { email, role, reason }) => {
    const user = await byEmail(ctx, email);
    if (user.role !== "admin") throw new ConvexError("To konto nie jest administratorem.");
    const row = await getStaffMember(ctx, user._id);
    if (row) await ctx.db.patch("staffMembers", row._id, { role });
    else await ctx.db.insert("staffMembers", { userId: user._id, role });
    await logAudit(ctx, { action: "staff.grant", target: user.email, details: `${role}; ${reason}` });
    return "ok";
  },
});

// npx convex run staff:revoke '{"email":"...","reason":"..."}' — odbiera finanse i od razu wylogowuje.
export const revoke = internalMutation({
  args: { email: v.string(), reason: v.string() },
  handler: async (ctx, { email, reason }) => {
    const user = await byEmail(ctx, email);
    const row = await getStaffMember(ctx, user._id);
    if (row) {
      // Ostatniego wpisu nie usuwamy: pusta lista oznacza „przed wdrożeniem" i otworzyłaby płatności każdemu adminowi.
      if ((await ctx.db.query("staffMembers").take(2)).length < 2) throw new ConvexError("To ostatnia osoba z dostępem. Najpierw dodaj inną (staff:grant).");
      await ctx.db.delete("staffMembers", row._id);
    }
    await deleteAllSessions(ctx, user._id);
    await logAudit(ctx, { action: "staff.revoke", target: user.email, details: reason });
    return "ok";
  },
});

// Awaryjnie: ktoś stracił telefon I kody zapasowe. Potwierdź tożsamość rozmową, nie wiadomością.
// Usuwa metody drugiego kroku, wylogowuje i przez 30 minut pozwala zmienić hasło samym mailem.
// Finanse są zablokowane do czasu ponownej konfiguracji (requireFinance wymaga kodów zapasowych).
export const recover = internalMutation({
  args: { email: v.string(), reason: v.string() },
  handler: async (ctx, { email, reason }) => {
    const user = await byEmail(ctx, email);
    await deleteAllFactors(ctx, user._id);
    await deleteAllSessions(ctx, user._id);
    await clearAllLimits(ctx, user._id); // ktoś mógł celowo wyczerpać limity tego konta
    await ctx.db.insert("resetGrants", { userId: user._id, expiresAt: Date.now() + 30 * 60_000 });
    await logAudit(ctx, { action: "staff.recover", target: user.email, details: reason });
    if (user.email) await ctx.scheduler.runAfter(0, internal.securityMails.sendNotice, { to: user.email, kind: "change", what: "awaryjne odzyskiwanie dostępu" });
    return "ok";
  },
});

// Pierwszy administrator (dawniej przycisk „Zostań administratorem" w panelu).
export const firstAdmin = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    if ((await ctx.db.query("users").withIndex("by_role", (q) => q.eq("role", "admin")).take(1)).length) {
      throw new ConvexError("Administrator już istnieje. Kolejnych dodaje się w panelu: Użytkownicy.");
    }
    const user = await byEmail(ctx, email);
    await ctx.db.patch("users", user._id, { role: "admin" });
    await logAudit(ctx, { action: "staff.firstAdmin", target: user.email });
    return "ok";
  },
});

// Przegląd przed wdrożeniem: kto jest adminem i na jakim etapie konfiguracji.
export const report = internalQuery({
  args: {},
  handler: async (ctx) => {
    const admins = await ctx.db.query("users").withIndex("by_role", (q) => q.eq("role", "admin")).take(50);
    return await Promise.all(
      admins.map(async (u) => ({
        email: u.email,
        emailVerified: !!u.emailVerificationTime,
        finance: (await getStaffMember(ctx, u._id))?.role ?? null,
        passkeys: (await ctx.db.query("passkeys").withIndex("by_userId", (q) => q.eq("userId", u._id)).take(20)).length,
        setUp: await isSecuritySetUp(ctx, u._id),
      })),
    );
  },
});
