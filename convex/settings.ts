import { query, mutation } from "./_generated/server";
import { v } from "convex/values";
import { requireAdmin, requirePaymentsFresh } from "./lib";
import { logAudit } from "./audit";
import { enqueueEmail, STAGGER_MS } from "./outbox";
import { tpl } from "./emails";

// Publiczny odczyt ustawień strony (zwraca null, jeśli jeszcze nie ustawione).
export const get = query({
  args: {},
  handler: async (ctx) => {
    const row = (await ctx.db.query("siteSettings").take(1))[0];
    if (!row) return null;
    const regulationsPdfUrl = row.regulationsPdfId
      ? await ctx.storage.getUrl(row.regulationsPdfId)
      : null;
    const aboutImageUrl = row.aboutImageId
      ? await ctx.storage.getUrl(row.aboutImageId)
      : null;
    const campsOfferPdfUrl = row.campsOfferPdfId
      ? await ctx.storage.getUrl(row.campsOfferPdfId)
      : null;
    const contractPdfUrl = row.contractPdfId
      ? await ctx.storage.getUrl(row.contractPdfId)
      : null;
    const campsPosterUrl = row.campsPosterId
      ? await ctx.storage.getUrl(row.campsPosterId)
      : null;
    return { ...row, regulationsPdfUrl, aboutImageUrl, campsOfferPdfUrl, contractPdfUrl, campsPosterUrl };
  },
});

// Admin: ustawienie/usunięcie zdjęcia sekcji „O mnie" (pomiń storageId, by usunąć).
export const setAboutImage = mutation({
  args: { storageId: v.optional(v.id("_storage")) },
  handler: async (ctx, { storageId }) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    if (existing) {
      if (existing.aboutImageId && existing.aboutImageId !== storageId) {
        await ctx.storage.delete(existing.aboutImageId);
      }
      await ctx.db.patch("siteSettings", existing._id, { aboutImageId: storageId });
    } else {
      await ctx.db.insert("siteSettings", { recruitmentOpen: false, aboutImageId: storageId });
    }
  },
});

// Admin: pokazanie / ukrycie grafiku (siatki grup i godzin) publicznie i dla rodziców.
export const setScheduleLive = mutation({
  args: { live: v.boolean() },
  handler: async (ctx, { live }) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    if (existing) {
      await ctx.db.patch("siteSettings", existing._id, { scheduleLive: live });
    } else {
      await ctx.db.insert("siteSettings", {
        recruitmentOpen: false,
        scheduleLive: live,
      });
    }
  },
});

// Admin: ustawienie/usunięcie PDF regulaminu (pomiń storageId, by usunąć).
export const setRegulationsPdf = mutation({
  args: { storageId: v.optional(v.id("_storage")) },
  handler: async (ctx, { storageId }) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    if (existing) {
      if (existing.regulationsPdfId && existing.regulationsPdfId !== storageId) {
        await ctx.storage.delete(existing.regulationsPdfId);
      }
      await ctx.db.patch("siteSettings", existing._id, { regulationsPdfId: storageId });
    } else {
      await ctx.db.insert("siteSettings", { recruitmentOpen: false, regulationsPdfId: storageId });
    }
  },
});

// Admin: ustawienie/usunięcie PDF umowy (pomiń storageId, by usunąć/ukryć przycisk).
export const setContractPdf = mutation({
  args: { storageId: v.optional(v.id("_storage")) },
  handler: async (ctx, { storageId }) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    if (existing) {
      if (existing.contractPdfId && existing.contractPdfId !== storageId) {
        await ctx.storage.delete(existing.contractPdfId);
      }
      await ctx.db.patch("siteSettings", existing._id, { contractPdfId: storageId });
    } else {
      await ctx.db.insert("siteSettings", { recruitmentOpen: false, contractPdfId: storageId });
    }
  },
});

// Admin: ustawienie/usunięcie PDF z ofertą obozów (pomiń storageId, by usunąć/ukryć przycisk).
export const setCampsOfferPdf = mutation({
  args: { storageId: v.optional(v.id("_storage")) },
  handler: async (ctx, { storageId }) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    if (existing) {
      if (existing.campsOfferPdfId && existing.campsOfferPdfId !== storageId) {
        await ctx.storage.delete(existing.campsOfferPdfId);
      }
      await ctx.db.patch("siteSettings", existing._id, { campsOfferPdfId: storageId });
    } else {
      await ctx.db.insert("siteSettings", { recruitmentOpen: false, campsOfferPdfId: storageId });
    }
  },
});

// Admin: ustawienie/usunięcie plakatu kolonii (zdjęcie pod opisem; pomiń storageId, by usunąć).
export const setCampsPoster = mutation({
  args: { storageId: v.optional(v.id("_storage")) },
  handler: async (ctx, { storageId }) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    if (existing) {
      if (existing.campsPosterId && existing.campsPosterId !== storageId) {
        await ctx.storage.delete(existing.campsPosterId);
      }
      await ctx.db.patch("siteSettings", existing._id, { campsPosterId: storageId });
    } else {
      await ctx.db.insert("siteSettings", { recruitmentOpen: false, campsPosterId: storageId });
    }
  },
});

// Dane do wpłat widoczne na stronie i w przypomnieniach. Podmiana numeru konta = pieniądze trafiają do kogoś innego,
// dlatego zmienić je mogą tylko osoby z dostępem do finansów, po świeżym potwierdzeniu.
const PAYMENT_FIELDS = { paymentAccount: "numer konta", paymentDeadline: "termin", paymentNote: "uwaga" } as const;

// Aktualizacja ustawień (tylko admin). Upsert pojedynczego dokumentu.
export const update = mutation({
  args: {
    recruitmentOpen: v.optional(v.boolean()),
    recruitmentOpensAt: v.optional(v.number()),
    recruitmentClosesAt: v.optional(v.number()),
    recruitmentInfo: v.optional(v.string()),
    recruitmentMode: v.optional(v.union(v.literal("hidden"), v.literal("soon"), v.literal("open"))),
    recruitmentTitle: v.optional(v.string()),
    recruitmentSoonTitle: v.optional(v.string()),
    recruitmentSoonText: v.optional(v.string()),
    recruitmentClosedText: v.optional(v.string()),
    scheduleLive: v.optional(v.boolean()),
    heroEyebrow: v.optional(v.string()),
    heroLine1: v.optional(v.string()),
    heroLine2: v.optional(v.string()),
    heroSubtitle: v.optional(v.string()),
    heroStat1Value: v.optional(v.string()),
    heroStat1Label: v.optional(v.string()),
    heroStat2Value: v.optional(v.string()),
    heroStat2Label: v.optional(v.string()),
    heroTagline: v.optional(v.string()),
    aboutEyebrow: v.optional(v.string()),
    aboutTitle: v.optional(v.string()),
    aboutRole: v.optional(v.string()),
    aboutText: v.optional(v.string()),
    aboutBadge: v.optional(v.string()),
    instructorsHeading: v.optional(v.string()),
    gridEyebrow: v.optional(v.string()),
    gridTitle: v.optional(v.string()),
    pricesEyebrow: v.optional(v.string()),
    pricesTitle: v.optional(v.string()),
    pricesIntro: v.optional(v.string()),
    siblingDiscounts: v.optional(v.string()),
    paymentAccount: v.optional(v.string()),
    paymentDeadline: v.optional(v.string()),
    paymentNote: v.optional(v.string()),
    galleryEyebrow: v.optional(v.string()),
    galleryTitle: v.optional(v.string()),
    regulationsEyebrow: v.optional(v.string()),
    regulationsTitle: v.optional(v.string()),
    campsOfferActive: v.optional(v.boolean()),
    campsBadge: v.optional(v.string()),
    campsTitle: v.optional(v.string()),
    campsDescription: v.optional(v.string()),
    campsDates: v.optional(v.string()),
    campsLocation: v.optional(v.string()),
    campsPrice: v.optional(v.string()),
    campsUpcomingHeading: v.optional(v.string()),
    campsEmptyText: v.optional(v.string()),
    campsPhotosHeading: v.optional(v.string()),
    formTitle: v.optional(v.string()),
    formSubtitle: v.optional(v.string()),
    formBenefit1: v.optional(v.string()),
    formBenefit2: v.optional(v.string()),
    formBenefit3: v.optional(v.string()),
    formSuccessTitle: v.optional(v.string()),
    formSuccessText: v.optional(v.string()),
    footerAbout: v.optional(v.string()),
    contactEmail: v.optional(v.string()),
    contactPhone: v.optional(v.string()),
    contactAddress: v.optional(v.string()),
    instagramUrl: v.optional(v.string()),
    facebookUrl: v.optional(v.string()),
    tiktokUrl: v.optional(v.string()),
    youtubeUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const existing = (await ctx.db.query("siteSettings").take(1))[0];
    // Formularz wysyła wszystkie pola, więc liczą się tylko rzeczywiście zmienione.
    const changed = (Object.keys(PAYMENT_FIELDS) as (keyof typeof PAYMENT_FIELDS)[]).filter((k) => args[k] !== undefined && args[k] !== (existing?.[k] ?? ""));
    if (changed.length) {
      const user = await requirePaymentsFresh(ctx);
      await logAudit(ctx, { user, action: "payment.settings", details: changed.map((k) => PAYMENT_FIELDS[k]).join(", ") });
    }
    // Tryb okienka wyznacza formularz: „Trwa nabór” = otwarty, „Nabór wkrótce” = zamknięty.
    // Przy trybie ukrytym o formularzu decyduje osobny przełącznik (zapisy w trakcie sezonu).
    if (args.recruitmentMode === "open") args.recruitmentOpen = true;
    if (args.recruitmentMode === "soon") args.recruitmentOpen = false;
    const wasOpen = existing?.recruitmentOpen ?? false;
    const willOpen = args.recruitmentOpen ?? wasOpen;

    let settingsId;
    if (existing) {
      await ctx.db.patch("siteSettings", existing._id, args);
      settingsId = existing._id;
    } else {
      settingsId = await ctx.db.insert("siteSettings", {
        recruitmentOpen: args.recruitmentOpen ?? false,
        ...args,
      });
    }

    // Nabór właśnie się otworzył (false → true) → powiadom osoby z listy oczekujących.
    if (!wasOpen && willOpen) {
      const waiting = (await ctx.db.query("waitlist").take(500)).filter((w) => !w.notified);
      let i = 0;
      for (const w of waiting) {
        await enqueueEmail(ctx, { to: w.email, kind: "waitlistOpened", content: tpl.waitlistOpened(), delayMs: i * STAGGER_MS });
        await ctx.db.patch("waitlist", w._id, { notified: true });
        i++;
      }
    }

    return settingsId;
  },
});
