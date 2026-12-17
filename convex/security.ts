import { query, mutation, internalQuery, internalMutation, MutationCtx, QueryCtx } from "./_generated/server";
import { v, ConvexError, Infer } from "convex/values";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import {
  assertFresh,
  canManageAdmins,
  getActiveSession,
  getCurrentUser,
  getStaffMember,
  getVerifiedSession,
  isSecondStepRequired,
  isSecuritySetUp,
  requirePaymentsFresh,
  requireUser,
} from "./lib";
import { logAudit } from "./audit";

// Drugi krok logowania, sesje panelu i limity prób — część bazodanowa.
// Kryptografia (skan twarzy, kody) jest w securityNode.ts; tutaj każda mutacja zużywa dowód jednorazowo.
// Błędny kod ZWRACA wynik zamiast rzucać błąd: wyjątek cofnąłby licznik prób.

const MIN = 60_000;
export const SESSION_MS = 12 * 60 * MIN; // sesja panelu
export const FRESH_MS = 10 * MIN; // świeże potwierdzenie przed finansami
const CODE_MS = 10 * MIN; // ważność kodu z maila i biletu resetu
const CODE_ATTEMPTS = 5;

// --- Pomocnicze ---

// Licznik prób w oknie czasu. Zwraca false, gdy limit wyczerpany.
async function takeAttempt(ctx: MutationCtx, key: string, max: number, windowMs: number): Promise<boolean> {
  const now = Date.now();
  const row = await ctx.db.query("securityLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  if (!row) {
    await ctx.db.insert("securityLimits", { key, count: 1, resetAt: now + windowMs });
    return true;
  }
  if (row.resetAt <= now) {
    await ctx.db.patch("securityLimits", row._id, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (row.count >= max) return false;
  await ctx.db.patch("securityLimits", row._id, { count: row.count + 1 });
  return true;
}

async function clearAttempts(ctx: MutationCtx, key: string) {
  const row = await ctx.db.query("securityLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
  if (row) await ctx.db.delete("securityLimits", row._id);
}

// Pula prób. Urządzenie, z którego ta osoba przeszła już drugi krok, ma własną, więc obcy,
// który wyczerpie wspólną pulę ("other"), nie zablokuje właścicielce jej telefonu i komputera.
async function pool(ctx: QueryCtx, userId: Id<"users">, deviceHash?: string): Promise<string> {
  if (!deviceHash) return "other";
  const known = await ctx.db.query("knownDevices").withIndex("by_userId_and_deviceHash", (q) => q.eq("userId", userId).eq("deviceHash", deviceHash)).first();
  return known?._id ?? "other";
}

async function clearPasswordLimit(ctx: MutationCtx, userId: Id<"users">) {
  for await (const a of ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", userId).eq("provider", "password"))) {
    for await (const l of ctx.db.query("authRateLimits").withIndex("identifier", (q) => q.eq("identifier", a._id))) await ctx.db.delete("authRateLimits", l._id);
  }
}

// Zdejmuje wszystkie blokady konta (udany reset hasła, staff:recover).
export async function clearAllLimits(ctx: MutationCtx, userId: Id<"users">) {
  for (const kind of ["second", "login", "code:second", "code:reset", "code:verify"]) {
    const prefix = `${kind}:${userId}:`;
    for await (const r of ctx.db.query("securityLimits").withIndex("by_key", (q) => q.gte("key", prefix).lt("key", prefix + "\uffff"))) await ctx.db.delete("securityLimits", r._id);
  }
  await clearPasswordLimit(ctx, userId);
}

async function deleteStaffSession(ctx: MutationCtx, sessionId: Id<"authSessions">) {
  for await (const r of ctx.db.query("staffSessions").withIndex("by_sessionId", (q) => q.eq("sessionId", sessionId))) await ctx.db.delete("staffSessions", r._id);
}

async function deleteAuthSession(ctx: MutationCtx, sessionId: Id<"authSessions">) {
  await deleteStaffSession(ctx, sessionId);
  for await (const t of ctx.db.query("authRefreshTokens").withIndex("sessionId", (q) => q.eq("sessionId", sessionId))) {
    await ctx.db.delete("authRefreshTokens", t._id);
  }
  if (await ctx.db.get("authSessions", sessionId)) await ctx.db.delete("authSessions", sessionId);
}

export async function deleteAllSessions(ctx: MutationCtx, userId: Id<"users">): Promise<number> {
  let n = 0;
  for await (const s of ctx.db.query("authSessions").withIndex("userId", (q) => q.eq("userId", userId))) {
    await deleteAuthSession(ctx, s._id);
    n++;
  }
  return n;
}

// Usuwa wszystkie metody drugiego kroku (utrata urządzeń, usunięcie konta).
export async function deleteAllFactors(ctx: MutationCtx, userId: Id<"users">) {
  for await (const r of ctx.db.query("passkeys").withIndex("by_userId", (q) => q.eq("userId", userId))) await ctx.db.delete("passkeys", r._id);
  for await (const r of ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", userId))) await ctx.db.delete("totpFactors", r._id);
  for await (const r of ctx.db.query("backupCodes").withIndex("by_userId", (q) => q.eq("userId", userId))) await ctx.db.delete("backupCodes", r._id);
  for await (const r of ctx.db.query("emailCodes").withIndex("by_userId_and_purpose_and_ref", (q) => q.eq("userId", userId))) await ctx.db.delete("emailCodes", r._id);
  for await (const r of ctx.db.query("resetTickets").withIndex("by_userId", (q) => q.eq("userId", userId))) await ctx.db.delete("resetTickets", r._id);
  for await (const r of ctx.db.query("resetGrants").withIndex("by_userId", (q) => q.eq("userId", userId))) await ctx.db.delete("resetGrants", r._id);
  for await (const r of ctx.db.query("knownDevices").withIndex("by_userId_and_deviceHash", (q) => q.eq("userId", userId))) await ctx.db.delete("knownDevices", r._id);
}

async function userByEmail(ctx: QueryCtx, email: string): Promise<Doc<"users"> | null> {
  const account = await ctx.db
    .query("authAccounts")
    .withIndex("providerAndAccountId", (q) => q.eq("provider", "password").eq("providerAccountId", email))
    .unique();
  return account ? await ctx.db.get("users", account.userId) : null;
}

async function factorsOf(ctx: QueryCtx, userId: Id<"users">) {
  const passkeys = await ctx.db.query("passkeys").withIndex("by_userId", (q) => q.eq("userId", userId)).take(20);
  const totp = await ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();
  const backup = await ctx.db.query("backupCodes").withIndex("by_userId", (q) => q.eq("userId", userId)).take(50);
  return { passkeys, totp: totp?.confirmed ? totp : null, backupLeft: backup.filter((b) => !b.usedAt && !b.pending).length };
}

function keysForNode(f: Awaited<ReturnType<typeof factorsOf>>) {
  return {
    passkeys: f.passkeys.map((p) => ({ credentialId: p.credentialId, publicKey: p.publicKey, counter: p.counter, transports: p.transports })),
    totp: f.totp ? { secret: f.totp.secret } : null,
  };
}

function maskEmail(email: string): string {
  const [name, domain] = email.split("@");
  return `${name.slice(0, 2)}${"•".repeat(Math.max(2, name.length - 2))}@${domain ?? ""}`;
}

// --- Stan zabezpieczeń dla ekranów ---

export const status = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const base = { email: user.email ?? "", emailVerified: !!user.emailVerificationTime };
    if (user.role !== "admin") return { ...base, staff: null };
    const session = await getVerifiedSession(ctx);
    const f = await factorsOf(ctx, user._id);
    return {
      ...base,
      staff: {
        required: await isSecondStepRequired(ctx, user._id),
        verified: session !== null,
        fresh: session?.fresh ?? false,
        strong: session?.strong ?? false,
        setUp: await isSecuritySetUp(ctx, user._id),
        finance: (await getStaffMember(ctx, user._id)) !== null,
        // Przed wdrożeniem (nikt nie ma wpisu w staffMembers) płatności widzi każdy dotychczasowy admin.
        payments: await canManageAdmins(ctx, user._id),
        manageAdmins: await canManageAdmins(ctx, user._id),
        maskedEmail: maskEmail(user.email ?? ""),
        methods: { passkey: f.passkeys.length, totp: f.totp !== null, backup: f.backupLeft },
      },
    };
  },
});

// Lista urządzeń i sesji do zakładki „Bezpieczeństwo".
export const overview = query({
  args: {},
  handler: async (ctx) => {
    const current = await getVerifiedSession(ctx);
    if (!current) return null;
    const f = await factorsOf(ctx, current.userId);
    const rows = await ctx.db.query("staffSessions").withIndex("by_userId", (q) => q.eq("userId", current.userId)).take(50);
    // Zwykłe „Wyloguj" usuwa tylko sesję logowania — takich wpisów już nie pokazujemy.
    const alive = await Promise.all(rows.map((s) => ctx.db.get("authSessions", s.sessionId)));
    const sessions = rows.filter((_, i) => alive[i] !== null);
    return {
      passkeys: f.passkeys.map((p) => ({ _id: p._id, name: p.name, createdAt: p._creationTime, lastUsedAt: p.lastUsedAt ?? null })),
      totp: f.totp !== null,
      backupLeft: f.backupLeft,
      sessions: sessions.map((s) => ({ _id: s._id, device: s.device, since: s._creationTime, expiresAt: s.expiresAt, current: s._id === current._id })),
    };
  },
});

// --- Operacje użytkownika ---

export const signOutEverywhere = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    // Samo (np. wykradzione) hasło nie wystarcza, żeby wyrzucić kogoś z panelu.
    if (user.role === "admin" && (await isSecondStepRequired(ctx, user._id)) && !(await getVerifiedSession(ctx))) {
      throw new ConvexError("Potwierdź logowanie drugim krokiem.");
    }
    const n = await deleteAllSessions(ctx, user._id);
    if (user.role === "admin") await logAudit(ctx, { user, action: "session.signOutEverywhere", details: `sesji: ${n}` });
    return n;
  },
});

// Zmiana zabezpieczeń wymaga świeżego potwierdzenia czymś mocniejszym niż mail.
// Wyjątek: pierwsza konfiguracja, gdy kodów zapasowych jeszcze nie ma.
async function requireFactorChange(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requireUser(ctx);
  if (user.role !== "admin") throw new ConvexError("Brak uprawnień administratora.");
  const session = await getVerifiedSession(ctx);
  assertFresh(session);
  if (!session!.strong && (await isSecuritySetUp(ctx, user._id))) {
    throw new ConvexError("Do zmiany zabezpieczeń użyj skanu twarzy, kodu z aplikacji lub kodu zapasowego — kod z maila nie wystarczy.");
  }
  return user;
}

async function noticeFactorChange(ctx: MutationCtx, user: Doc<"users">, what: string) {
  await logAudit(ctx, { user, action: "security.change", details: what });
  if (user.email) await ctx.scheduler.runAfter(0, internal.securityMails.sendNotice, { to: user.email, kind: "change", what });
}

export const removePasskey = mutation({
  args: { id: v.id("passkeys") },
  handler: async (ctx, { id }) => {
    const user = await requireFactorChange(ctx);
    const row = await ctx.db.get("passkeys", id);
    if (!row || row.userId !== user._id) return;
    await ctx.db.delete("passkeys", id);
    await noticeFactorChange(ctx, user, `usunięto urządzenie: ${row.name}`);
  },
});

export const removeTotp = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireFactorChange(ctx);
    const row = await ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", user._id)).unique();
    if (!row) return;
    await ctx.db.delete("totpFactors", row._id);
    await noticeFactorChange(ctx, user, "wyłączono kody z aplikacji");
  },
});

// Eksport danych finansowych: świeże potwierdzenie, wpis w rejestrze i powiadomienie mailem.
export const authorizeExport = mutation({
  args: { what: v.string() },
  handler: async (ctx, { what }) => {
    const user = await requirePaymentsFresh(ctx);
    const target = what.slice(0, 80);
    await logAudit(ctx, { user, action: "finance.export", target });
    if (user.email) await ctx.scheduler.runAfter(0, internal.securityMails.sendNotice, { to: user.email, kind: "export", what: target });
    return true;
  },
});

// --- Wewnętrzne: wołane z securityNode.ts i auth.ts ---

export const recordFailedPassword = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const user = await userByEmail(ctx, email);
    if (user?.role !== "admin") return;
    await logDenied(ctx, user._id, "login.password");
  },
});

// Logowanie ze znanego urządzenia personelu: zdejmuje limit haseł nabity z innych urządzeń.
// Znane urządzenie ma własny limit, więc zgadywanie nadal jest niemożliwe.
export const beforeKnownDeviceLogin = internalMutation({
  args: { email: v.string(), deviceHash: v.string() },
  handler: async (ctx, { email, deviceHash }) => {
    const user = await userByEmail(ctx, email);
    if (user?.role !== "admin") return;
    const p = await pool(ctx, user._id, deviceHash);
    if (p !== "other" && (await takeAttempt(ctx, `login:${user._id}:${p}`, 10, 60 * MIN))) await clearPasswordLimit(ctx, user._id);
  },
});

// Kto pyta i jakie ma metody (dla akcji Node, które nie mają dostępu do bazy).
export const context = internalQuery({
  args: {},
  handler: async (ctx) => {
    const session = await getActiveSession(ctx);
    const user = session ? await ctx.db.get("users", session.userId) : null;
    if (!session || !user) return null;
    return {
      userId: user._id,
      sessionId: session._id,
      email: user.email ?? "",
      isAdmin: user.role === "admin",
      ...keysForNode(await factorsOf(ctx, user._id)),
    };
  },
});

const challengeKind = v.union(v.literal("register"), v.literal("login"), v.literal("reset"));

export const startChallenge = internalMutation({
  args: { kind: challengeKind, ref: v.string(), challenge: v.string() },
  handler: async (ctx, { kind, ref, challenge }) => {
    for await (const r of ctx.db.query("webauthnChallenges").withIndex("by_kind_and_ref", (q) => q.eq("kind", kind).eq("ref", ref))) {
      await ctx.db.delete("webauthnChallenges", r._id);
    }
    await ctx.db.insert("webauthnChallenges", { kind, ref, challenge, expiresAt: Date.now() + 5 * MIN });
  },
});

// Wyzwanie można zużyć tylko raz, niezależnie od wyniku.
export const takeChallenge = internalMutation({
  args: { kind: challengeKind, ref: v.string() },
  handler: async (ctx, { kind, ref }): Promise<string | null> => {
    const row = await ctx.db.query("webauthnChallenges").withIndex("by_kind_and_ref", (q) => q.eq("kind", kind).eq("ref", ref)).first();
    if (!row) return null;
    await ctx.db.delete("webauthnChallenges", row._id);
    return row.expiresAt > Date.now() ? row.challenge : null;
  },
});

// Rezerwuje próbę PRZED sprawdzeniem kodu — równoległe zgadywanie też się liczy.
// Tylko dla krótkich kodów (aplikacja, mail). Podpisu i kodu zapasowego nie da się zgadnąć,
// a wspólny limit pozwalałby osobie z wykradzionym hasłem zablokować właścicielce także te sposoby.
export const reserveSecondStep = internalMutation({
  args: { userId: v.id("users"), deviceHash: v.optional(v.string()), setup: v.optional(v.boolean()) },
  handler: async (ctx, { userId, deviceHash, setup }): Promise<boolean> => {
    const p = setup ? "setup" : await pool(ctx, userId, deviceHash);
    const ok = await takeAttempt(ctx, `second:${userId}:${p}`, 8, 15 * MIN);
    if (!ok) await logDenied(ctx, userId, "login.second", "limit prób");
    return ok;
  },
});

// Odmowy w rejestrze, najwyżej 20 na godzinę — żeby atak go nie zalał.
async function logDenied(ctx: MutationCtx, userId: Id<"users">, action: string, details?: string) {
  if (await takeAttempt(ctx, `deniedLog:${userId}`, 20, 60 * MIN)) {
    await logAudit(ctx, { user: await ctx.db.get("users", userId), action, result: "denied", details });
  }
}

// Dowód drugiego kroku. Podpis passkey i kod z aplikacji sprawdziła akcja Node; tu następuje jednorazowe zużycie.
export const proofV = v.union(
  v.object({ method: v.literal("passkey"), credentialId: v.string(), counter: v.number() }),
  v.object({ method: v.literal("totp"), step: v.number() }),
  v.object({ method: v.literal("backup"), hash: v.string() }),
  v.object({ method: v.literal("email"), hash: v.string() }),
);
export type Proof = Infer<typeof proofV>;
type Purpose = Doc<"emailCodes">["purpose"];

async function consumeEmailCode(ctx: MutationCtx, userId: Id<"users">, purpose: Purpose, ref: string, hash: string): Promise<boolean> {
  const row = await ctx.db.query("emailCodes").withIndex("by_userId_and_purpose_and_ref", (q) => q.eq("userId", userId).eq("purpose", purpose).eq("ref", ref)).unique();
  if (!row) return false;
  if (row.expiresAt <= Date.now() || row.attempts >= CODE_ATTEMPTS) {
    await ctx.db.delete("emailCodes", row._id);
    return false;
  }
  if (row.hash !== hash) {
    await ctx.db.patch("emailCodes", row._id, { attempts: row.attempts + 1 });
    return false;
  }
  await ctx.db.delete("emailCodes", row._id);
  return true;
}

async function consumeProof(ctx: MutationCtx, userId: Id<"users">, sessionRef: string, p: Proof): Promise<boolean> {
  if (p.method === "passkey") {
    const row = await ctx.db.query("passkeys").withIndex("by_credentialId", (q) => q.eq("credentialId", p.credentialId)).unique();
    if (!row || row.userId !== userId) return false;
    await ctx.db.patch("passkeys", row._id, { counter: p.counter, lastUsedAt: Date.now() });
    return true;
  }
  if (p.method === "totp") {
    const row = await ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();
    if (!row?.confirmed || p.step <= row.lastStep) return false;
    await ctx.db.patch("totpFactors", row._id, { lastStep: p.step });
    return true;
  }
  if (p.method === "backup") {
    const rows = await ctx.db.query("backupCodes").withIndex("by_userId", (q) => q.eq("userId", userId)).take(50);
    const row = rows.find((r) => r.hash === p.hash && !r.usedAt && !r.pending);
    if (!row) return false;
    await ctx.db.patch("backupCodes", row._id, { usedAt: Date.now() });
    return true;
  }
  return await consumeEmailCode(ctx, userId, "second", sessionRef, p.hash);
}

export const completeSecondStep = internalMutation({
  args: { proof: proofV, deviceHash: v.string(), device: v.string() },
  handler: async (ctx, { proof, deviceHash, device }): Promise<boolean> => {
    const session = await getActiveSession(ctx);
    const user = session ? await ctx.db.get("users", session.userId) : null;
    if (!session || user?.role !== "admin") return false;
    if (!(await consumeProof(ctx, user._id, session._id, proof))) {
      await logDenied(ctx, user._id, "login.second", proof.method);
      return false;
    }
    await clearAttempts(ctx, `second:${user._id}:${await pool(ctx, user._id, deviceHash)}`);
    const now = Date.now();
    const freshUntil = now + FRESH_MS;
    const fields = { method: proof.method, strong: proof.method !== "email", fresh: true, freshUntil };
    const existing = await getVerifiedSession(ctx);
    let id: Id<"staffSessions">;
    if (existing) {
      id = existing._id;
      await ctx.db.patch("staffSessions", id, fields); // 12 h liczy się od zalogowania, potwierdzenie go nie przedłuża
    } else {
      await deleteStaffSession(ctx, session._id); // wygasły wpis, którego nie zdążyła usunąć zaplanowana funkcja
      const expiresAt = now + SESSION_MS;
      id = await ctx.db.insert("staffSessions", { sessionId: session._id, userId: user._id, ...fields, expiresAt, device });
      await ctx.scheduler.runAt(expiresAt, internal.security.expireSession, { id });
    }
    await ctx.scheduler.runAt(freshUntil, internal.security.endFresh, { id, freshUntil });
    // Kod odebrany z maila potwierdza też, że skrzynka należy do tej osoby.
    if (proof.method === "email" && !user.emailVerificationTime) await ctx.db.patch("users", user._id, { emailVerificationTime: now });
    await logAudit(ctx, { user, action: existing ? "login.confirm" : "login.second", details: `${proof.method}, ${device}` });

    const known = await ctx.db.query("knownDevices").withIndex("by_userId_and_deviceHash", (q) => q.eq("userId", user._id).eq("deviceHash", deviceHash)).unique();
    if (!known) {
      await ctx.db.insert("knownDevices", { userId: user._id, deviceHash });
      if (user.email) await ctx.scheduler.runAfter(0, internal.securityMails.sendNotice, { to: user.email, kind: "newDevice", what: device });
    }
    return true;
  },
});

// Po 12 h kończy się całe logowanie — znowu potrzebne hasło i drugi krok.
export const expireSession = internalMutation({
  args: { id: v.id("staffSessions") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get("staffSessions", id);
    if (row) await deleteAuthSession(ctx, row.sessionId);
  },
});

export const endFresh = internalMutation({
  args: { id: v.id("staffSessions"), freshUntil: v.number() },
  handler: async (ctx, { id, freshUntil }) => {
    const row = await ctx.db.get("staffSessions", id);
    if (row && row.freshUntil === freshUntil) await ctx.db.patch("staffSessions", id, { fresh: false });
  },
});

// --- Kody z maila ---

async function putEmailCode(ctx: MutationCtx, userId: Id<"users">, purpose: Purpose, ref: string, hash: string) {
  for await (const r of ctx.db.query("emailCodes").withIndex("by_userId_and_purpose_and_ref", (q) => q.eq("userId", userId).eq("purpose", purpose))) {
    if (r.ref === ref || r.expiresAt <= Date.now()) await ctx.db.delete("emailCodes", r._id);
  }
  await ctx.db.insert("emailCodes", { userId, purpose, ref, hash, attempts: 0, expiresAt: Date.now() + CODE_MS });
}

// Zapisuje skrót nowego kodu (unieważnia poprzedni). null = limit albo brak uprawnień.
export const issueEmailCode = internalMutation({
  args: { purpose: v.union(v.literal("second"), v.literal("verify")), hash: v.string(), deviceHash: v.optional(v.string()) },
  handler: async (ctx, { purpose, hash, deviceHash }): Promise<string | null> => {
    const session = await getActiveSession(ctx);
    const user = session ? await ctx.db.get("users", session.userId) : null;
    if (!session || !user?.email || (purpose === "second" && user.role !== "admin")) return null;
    if (!(await takeAttempt(ctx, `code:${purpose}:${user._id}:${await pool(ctx, user._id, deviceHash)}`, 5, 60 * MIN))) return null;
    // Wspólny limit: zakładanie kont na cudze adresy nie może wyczerpać puli maili strony.
    if (purpose === "verify" && !(await takeAttempt(ctx, "code:verify:all", 60, 60 * MIN))) return null;
    await putEmailCode(ctx, user._id, purpose, purpose === "second" ? session._id : "verify", hash);
    return user.email;
  },
});

export const issueResetCode = internalMutation({
  args: { email: v.string(), hash: v.string(), ref: v.string(), deviceHash: v.optional(v.string()) },
  handler: async (ctx, { email, hash, ref, deviceHash }): Promise<string | null> => {
    const user = await userByEmail(ctx, email);
    if (!user?.email) return null;
    const granted = await hasResetGrant(ctx, user._id);
    const key = `code:reset:${user._id}:${granted ? "grant" : await pool(ctx, user._id, deviceHash)}`;
    if (!(await takeAttempt(ctx, key, granted ? 10 : 3, 60 * MIN))) return null;
    await putEmailCode(ctx, user._id, "reset", ref, hash);
    return user.email;
  },
});

export const completeEmailVerification = internalMutation({
  args: { hash: v.string() },
  handler: async (ctx, { hash }): Promise<boolean> => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await consumeEmailCode(ctx, user._id, "verify", "verify", hash))) return false;
    await ctx.db.patch("users", user._id, { emailVerificationTime: Date.now() });
    return true;
  },
});

// --- Reset hasła: kod z maila → bilet → (personel) drugi krok inny niż mail → nowe hasło ---

async function hasResetGrant(ctx: QueryCtx, userId: Id<"users">): Promise<boolean> {
  const grant = await ctx.db.query("resetGrants").withIndex("by_userId", (q) => q.eq("userId", userId)).first();
  return !!grant && grant.expiresAt > Date.now();
}

async function resetInfo(ctx: QueryCtx, user: Doc<"users">) {
  const factors = await factorsOf(ctx, user._id);
  return {
    factors,
    needsSecond: user.role === "admin" && !(await hasResetGrant(ctx, user._id)),
    methods: { passkey: factors.passkeys.length, totp: factors.totp !== null, backup: factors.backupLeft },
  };
}

async function validTicket(ctx: QueryCtx, tokenHash: string) {
  const t = await ctx.db.query("resetTickets").withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash)).unique();
  return t && t.expiresAt > Date.now() ? t : null;
}

export const openResetTicket = internalMutation({
  args: { email: v.string(), ref: v.string(), codeHash: v.string(), tokenHash: v.string() },
  handler: async (ctx, { email, ref, codeHash, tokenHash }) => {
    const user = await userByEmail(ctx, email);
    if (!user || !(await consumeEmailCode(ctx, user._id, "reset", ref, codeHash))) return null;
    await ctx.db.insert("resetTickets", { userId: user._id, tokenHash, expiresAt: Date.now() + CODE_MS });
    const { needsSecond, methods } = await resetInfo(ctx, user);
    return { needsSecond, methods };
  },
});

export const resetContext = internalQuery({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    const t = await validTicket(ctx, tokenHash);
    const user = t ? await ctx.db.get("users", t.userId) : null;
    if (!user?.email) return null;
    const { needsSecond, factors } = await resetInfo(ctx, user);
    return { userId: user._id, email: user.email, isAdmin: user.role === "admin", needsSecond, ...keysForNode(factors) };
  },
});

// Zużywa bilet i dowód. Potem akcja zapisuje nowe hasło i woła finishReset.
export const completeReset = internalMutation({
  args: { tokenHash: v.string(), proof: v.optional(proofV) },
  handler: async (ctx, { tokenHash, proof }): Promise<boolean> => {
    const t = await validTicket(ctx, tokenHash);
    const user = t ? await ctx.db.get("users", t.userId) : null;
    if (!t || !user) return false;
    const { needsSecond } = await resetInfo(ctx, user);
    // Kod z maila nie liczy się drugi raz: skrzynka potwierdziła już pierwszy krok.
    if (needsSecond && (!proof || proof.method === "email" || !(await consumeProof(ctx, user._id, "", proof)))) {
      await logDenied(ctx, user._id, "password.reset", proof?.method);
      return false;
    }
    for await (const r of ctx.db.query("resetTickets").withIndex("by_userId", (q) => q.eq("userId", user._id))) await ctx.db.delete("resetTickets", r._id);
    for await (const r of ctx.db.query("resetGrants").withIndex("by_userId", (q) => q.eq("userId", user._id))) await ctx.db.delete("resetGrants", r._id);
    if (!user.emailVerificationTime) await ctx.db.patch("users", user._id, { emailVerificationTime: Date.now() });
    return true;
  },
});

// Po zapisaniu nowego hasła: wylogowuje wszędzie (także logowania starym hasłem z ostatniej chwili),
// zdejmuje blokady i dopiero teraz powiadamia, że hasło zmieniono.
export const finishReset = internalMutation({
  args: { userId: v.id("users"), method: v.string() },
  handler: async (ctx, { userId, method }) => {
    const user = await ctx.db.get("users", userId);
    if (!user) return;
    await deleteAllSessions(ctx, userId);
    await clearAllLimits(ctx, userId);
    if (user.role === "admin") await logAudit(ctx, { user, action: "password.reset", details: method });
    if (user.email) await ctx.scheduler.runAfter(0, internal.securityMails.sendNotice, { to: user.email, kind: "password", what: "" });
  },
});

// --- Dodawanie metod ---

export const assertFactorChange = internalQuery({
  args: {},
  handler: async (ctx) => {
    await requireFactorChange(ctx);
    return null;
  },
});

export const addPasskey = internalMutation({
  args: { credentialId: v.string(), publicKey: v.string(), counter: v.number(), transports: v.array(v.string()), name: v.string() },
  handler: async (ctx, args) => {
    const user = await requireFactorChange(ctx);
    const dup = await ctx.db.query("passkeys").withIndex("by_credentialId", (q) => q.eq("credentialId", args.credentialId)).unique();
    if (dup) throw new ConvexError("To urządzenie jest już dodane.");
    await ctx.db.insert("passkeys", { userId: user._id, ...args });
    await noticeFactorChange(ctx, user, `dodano urządzenie: ${args.name}`);
  },
});

export const putTotp = internalMutation({
  args: { secret: v.string() },
  handler: async (ctx, { secret }) => {
    const user = await requireFactorChange(ctx);
    const row = await ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", user._id)).unique();
    if (row?.confirmed) throw new ConvexError("Aplikacja z kodami jest już włączona. Najpierw ją wyłącz.");
    if (row) await ctx.db.delete("totpFactors", row._id);
    await ctx.db.insert("totpFactors", { userId: user._id, secret, confirmed: false, lastStep: 0 });
  },
});

export const pendingTotp = internalQuery({
  args: {},
  handler: async (ctx): Promise<string | null> => {
    const user = await requireFactorChange(ctx);
    const row = await ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", user._id)).unique();
    return row && !row.confirmed ? row.secret : null;
  },
});

export const confirmTotp = internalMutation({
  args: { step: v.number() },
  handler: async (ctx, { step }) => {
    const user = await requireFactorChange(ctx);
    const row = await ctx.db.query("totpFactors").withIndex("by_userId", (q) => q.eq("userId", user._id)).unique();
    if (!row || row.confirmed) return;
    await ctx.db.patch("totpFactors", row._id, { confirmed: true, lastStep: step });
    await clearAttempts(ctx, `second:${user._id}:setup`);
    await noticeFactorChange(ctx, user, "włączono kody z aplikacji");
  },
});

// Nowe kody czekają na potwierdzenie zapisania; do tego czasu działają poprzednie.
export const putBackupCodes = internalMutation({
  args: { hashes: v.array(v.string()) },
  handler: async (ctx, { hashes }) => {
    const user = await requireFactorChange(ctx);
    for await (const r of ctx.db.query("backupCodes").withIndex("by_userId", (q) => q.eq("userId", user._id))) {
      if (r.pending) await ctx.db.delete("backupCodes", r._id);
    }
    for (const hash of hashes) await ctx.db.insert("backupCodes", { userId: user._id, hash, pending: true });
  },
});

export const confirmBackupCodes = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireFactorChange(ctx);
    const rows = await ctx.db.query("backupCodes").withIndex("by_userId", (q) => q.eq("userId", user._id)).take(50);
    if (!rows.some((r) => r.pending)) return false;
    for (const r of rows) {
      if (r.pending) await ctx.db.patch("backupCodes", r._id, { pending: undefined });
      else await ctx.db.delete("backupCodes", r._id);
    }
    await noticeFactorChange(ctx, user, "wygenerowano nowe kody zapasowe");
    return true;
  },
});
