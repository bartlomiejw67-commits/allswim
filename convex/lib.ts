import { getAuthSessionId, getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";
import { QueryCtx } from "./_generated/server";

declare const process: { env: Record<string, string | undefined> };

// Kod błędu dla operacji wymagających świeżego potwierdzenia (panel otwiera wtedy okienko drugiego kroku).
export const FRESH_REQUIRED = "FRESH_REQUIRED";

// Aktywna sesja z bazy albo null. Sam token jest ważny do godziny po wylogowaniu, więc nie wystarcza.
export async function getActiveSession(ctx: QueryCtx): Promise<Doc<"authSessions"> | null> {
  const [userId, sessionId] = await Promise.all([getAuthUserId(ctx), getAuthSessionId(ctx)]);
  if (userId === null || !sessionId) return null;
  const session = await ctx.db.get("authSessions", sessionId);
  if (!session || session.userId !== userId || session.expirationTime < Date.now()) return null;
  return session;
}

// Zwraca zalogowanego użytkownika lub null.
export async function getCurrentUser(
  ctx: QueryCtx,
): Promise<Doc<"users"> | null> {
  const session = await getActiveSession(ctx);
  if (session === null) return null;
  return await ctx.db.get("users", session.userId);
}

// Wymaga zalogowania — w przeciwnym razie rzuca błąd.
export async function requireUser(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await getCurrentUser(ctx);
  if (user === null) {
    throw new ConvexError("Musisz być zalogowany.");
  }
  return user;
}

// Wpis osoby z dostępem do finansów (Ola, operator) albo null.
export async function getStaffMember(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db.query("staffMembers").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();
}

// Czy ta osoba ustawiła już zabezpieczenia (kody zapasowe są obowiązkowym elementem konfiguracji).
export async function isSecuritySetUp(ctx: QueryCtx, userId: Id<"users">): Promise<boolean> {
  return (await ctx.db.query("backupCodes").withIndex("by_userId", (q) => q.eq("userId", userId)).take(50)).some((c) => !c.pending);
}

// Czy drugi krok jest wymagany. Na czas wdrożenia dotychczasowy admin bez konfiguracji działa jak wcześniej;
// STAFF_MFA_REQUIRED=1 włącza wymóg dla wszystkich.
export async function isSecondStepRequired(ctx: QueryCtx, userId: Id<"users">): Promise<boolean> {
  if (process.env.STAFF_MFA_REQUIRED === "1") return true;
  return (await getStaffMember(ctx, userId)) !== null || (await isSecuritySetUp(ctx, userId));
}

// Ważna sesja panelu potwierdzona drugim krokiem albo null.
// Wygasłe wpisy usuwa też zaplanowana funkcja — dzięki temu otwarte ekrany odświeżają się same.
export async function getVerifiedSession(ctx: QueryCtx): Promise<Doc<"staffSessions"> | null> {
  const session = await getActiveSession(ctx);
  if (!session) return null;
  const row = await ctx.db.query("staffSessions").withIndex("by_sessionId", (q) => q.eq("sessionId", session._id)).unique();
  if (!row || row.userId !== session.userId || row.expiresAt <= Date.now()) return null;
  return row;
}

// Wymaga roli administratora i (gdy obowiązuje) drugiego kroku.
export async function requireAdmin(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requireUser(ctx);
  if (user.role !== "admin") {
    throw new ConvexError("Brak uprawnień administratora.");
  }
  if ((await isSecondStepRequired(ctx, user._id)) && !(await getVerifiedSession(ctx))) {
    throw new ConvexError("Potwierdź logowanie drugim krokiem.");
  }
  return user;
}

export function assertFresh(session: Doc<"staffSessions"> | null) {
  if (!session || !session.fresh || session.freshUntil <= Date.now()) {
    throw new ConvexError({ code: FRESH_REQUIRED, message: "Potwierdź tożsamość, aby kontynuować." });
  }
}

// Wrażliwe operacje na kontach (role, usuwanie): admin + świeże potwierdzenie.
export async function requireAdminFresh(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requireAdmin(ctx);
  if (await isSecondStepRequired(ctx, user._id)) assertFresh(await getVerifiedSession(ctx));
  return user;
}

// Kto może nadawać role i usuwać konta administratorów: Ola i operator (staffMembers).
// Przed wdrożeniem, gdy lista jest pusta — jak dotąd każdy admin.
export async function canManageAdmins(ctx: QueryCtx, userId: Id<"users">): Promise<boolean> {
  return (await getStaffMember(ctx, userId)) !== null || (await ctx.db.query("staffMembers").take(1)).length === 0;
}

// FINANSE: tylko osoby z staffMembers, zawsze z drugim krokiem i ukończoną konfiguracją.
// Każda funkcja zwracająca dane banku musi zaczynać się od tej kontroli.
export async function requireFinance(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requireAdmin(ctx);
  if (!(await getStaffMember(ctx, user._id))) throw new ConvexError("Brak dostępu do finansów.");
  if (!(await isSecuritySetUp(ctx, user._id))) throw new ConvexError("Najpierw dokończ konfigurację zabezpieczeń.");
  return user;
}

// Szczegóły przelewów i eksport: dodatkowo potwierdzenie z ostatnich 10 minut.
export async function requireFinanceFresh(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requireFinance(ctx);
  assertFresh(await getVerifiedSession(ctx));
  return user;
}

// Eksport i zmiana danych do wpłat (numer konta na stronie): jak requirePayments + świeże potwierdzenie.
export async function requirePaymentsFresh(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requirePayments(ctx);
  if (await isSecondStepRequired(ctx, user._id)) assertFresh(await getVerifiedSession(ctx));
  return user;
}

// Dotychczasowy moduł płatności. Dopóki nikt nie ma wpisu w staffMembers (przed wdrożeniem),
// działa jak wcześniej; po pierwszym wpisie obowiązuje requireFinance. NIE używać dla danych banku.
export async function requirePayments(ctx: QueryCtx): Promise<Doc<"users">> {
  if ((await ctx.db.query("staffMembers").take(1)).length === 0) return await requireAdmin(ctx);
  return await requireFinance(ctx);
}

// Posortowane terminy danej grupy + ich deterministyczny podpis.
// Podpis służy do wykrywania zmian godzin między publikacjami (diff → mail).
export async function scheduleSignature(
  ctx: QueryCtx,
  groupId: Id<"groups"> | undefined,
): Promise<{
  times: { dayOfWeek: number; startTime: string; endTime: string }[];
  hash: string;
}> {
  if (!groupId) return { times: [], hash: "" };
  const entries = await ctx.db
    .query("scheduleEntries")
    .withIndex("by_group", (q) => q.eq("groupId", groupId))
    .collect();
  const times = entries
    .map((e) => ({
      dayOfWeek: e.dayOfWeek,
      startTime: e.startTime,
      endTime: e.endTime,
    }))
    .sort(
      (a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime),
    );
  // Podpis obejmuje też basen — przeniesienie grupy na inny basen = „zmiana grafiku" (mail do rodziców).
  const hash = entries
    .map((e) => `${e.dayOfWeek}|${e.startTime}|${e.endTime}|${e.poolId}`)
    .sort()
    .join(",");
  return { times, hash };
}

// Nazwa basenu grupy (cała grupa = jeden basen) — z jej pierwszego terminu.
export async function groupPoolName(
  ctx: QueryCtx,
  groupId: Id<"groups"> | undefined,
): Promise<string | null> {
  if (!groupId) return null;
  const entry = (
    await ctx.db
      .query("scheduleEntries")
      .withIndex("by_group", (q) => q.eq("groupId", groupId))
      .take(1)
  )[0];
  if (!entry) return null;
  const pool = await ctx.db.get("pools", entry.poolId);
  return pool?.name ?? null;
}
