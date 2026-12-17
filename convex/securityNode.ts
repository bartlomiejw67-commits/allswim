"use node";

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { action, ActionCtx } from "./_generated/server";
import { v, ConvexError, Infer } from "convex/values";
import { internal } from "./_generated/api";
import { modifyAccountCredentials } from "@convex-dev/auth/server";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "webauthn-server";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "webauthn-server";
import type { Id } from "./_generated/dataModel";
import type { Proof } from "./security";
import { codeMail, isTrial } from "./securityMails";
import { sendViaResend } from "./emails";

// Drugi krok logowania — część kryptograficzna (skan twarzy/passkey, kody z aplikacji, maila i zapasowe).
// Env: SECURITY_SECRET (min. 32 znaki), WEBAUTHN_RP_ID (np. allswim.pl), WEBAUTHN_ORIGINS (po przecinku).

const RP_NAME = "ALL SWIM";
const SCAN_MS = 3 * 60_000; // czas na wyjęcie telefonu i zeskanowanie kodu QR (domyślna minuta to za mało)
const BAD = "Nieprawidłowy albo zużyty kod.";
const LIMIT = "Za dużo prób. Odczekaj 15 minut i spróbuj ponownie.";
type Result = { ok: true } | { ok: false; error: string };
const fail = (error: string) => ({ ok: false as const, error });

// --- Sekrety i skróty ---

function key(purpose: string): Buffer {
  const secret = process.env.SECURITY_SECRET;
  if (!secret || secret.length < 32) throw new Error("Brak SECURITY_SECRET w ustawieniach Convex.");
  return createHmac("sha256", secret).update(purpose).digest();
}
const hmac = (purpose: string, value: string) => createHmac("sha256", key(purpose)).update(value).digest("hex");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex"); // tylko dla wartości losowych
const deviceKey = (deviceId?: string) => (deviceId ? sha256(deviceId.slice(0, 100)) : undefined); // tak samo liczy auth.ts

function encrypt(plain: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key("totp-encryption"), iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
function decrypt(stored: string): Buffer {
  const raw = Buffer.from(stored, "base64url");
  const d = createDecipheriv("aes-256-gcm", key("totp-encryption"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}

// --- Kody z aplikacji (TOTP, RFC 6238: SHA-1, 6 cyfr, 30 s — zgodne z Google Authenticator) ---

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + B32[(value << (5 - bits)) & 31] : out;
}

function totpAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", secret).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

// Zwraca krok czasu pasującego kodu (tolerancja ±30 s na rozjazd zegara) albo null.
function matchTotp(secret: Buffer, code: string): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(Date.now() / 30_000);
  for (const step of [now, now - 1, now + 1]) {
    if (timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

// --- WebAuthn (skan twarzy, odcisk palca) ---

function rp() {
  const rpID = process.env.WEBAUTHN_RP_ID;
  const origins = (process.env.WEBAUTHN_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!rpID || origins.length === 0) throw new Error("Brak WEBAUTHN_RP_ID / WEBAUTHN_ORIGINS w ustawieniach Convex.");
  return { rpID, origins };
}

type StoredKey = { credentialId: string; publicKey: string; counter: number; transports: string[] };
type Transports = NonNullable<RegistrationResponseJSON["response"]["transports"]>;

async function loginOptions(ctx: ActionCtx, kind: "login" | "reset", ref: string, keys: StoredKey[]): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const options = await generateAuthenticationOptions({
    rpID: rp().rpID,
    timeout: SCAN_MS,
    userVerification: "required", // twarz, palec albo PIN telefonu — samo posiadanie urządzenia nie wystarcza
    allowCredentials: keys.map((k) => ({ id: k.credentialId, transports: k.transports as Transports })),
  });
  await ctx.runMutation(internal.security.startChallenge, { kind, ref, challenge: options.challenge });
  return options;
}

// --- Dowód drugiego kroku ---

const factorV = v.union(
  v.object({ method: v.literal("passkey"), response: v.any() }),
  v.object({ method: v.union(v.literal("totp"), v.literal("email"), v.literal("backup")), code: v.string() }),
);

const isShortCode = (f: Infer<typeof factorV>) => f.method === "totp" || f.method === "email";
const normalizeBackup = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

// Sprawdza podpis/kod. Jednorazowe zużycie następuje później, w mutacji.
async function checkFactor(
  ctx: ActionCtx,
  who: { passkeys: StoredKey[]; totp: { secret: string } | null },
  factor: Infer<typeof factorV>,
  kind: "login" | "reset",
  ref: string,
): Promise<Proof | null> {
  if (factor.method === "passkey") {
    const expectedChallenge = await ctx.runMutation(internal.security.takeChallenge, { kind, ref });
    const response = factor.response as AuthenticationResponseJSON;
    const stored = who.passkeys.find((k) => k.credentialId === response?.id);
    if (!expectedChallenge || !stored) return null;
    const { rpID, origins } = rp();
    try {
      const r = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origins,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: stored.credentialId,
          publicKey: new Uint8Array(Buffer.from(stored.publicKey, "base64url")),
          counter: stored.counter,
          transports: stored.transports as Transports,
        },
      });
      return r.verified ? { method: "passkey", credentialId: stored.credentialId, counter: r.authenticationInfo.newCounter } : null;
    } catch {
      return null;
    }
  }
  if (factor.method === "totp") {
    const step = who.totp ? matchTotp(decrypt(who.totp.secret), factor.code.replace(/\s/g, "")) : null;
    return step === null ? null : { method: "totp", step };
  }
  if (factor.method === "backup") return { method: "backup", hash: hmac("backup", normalizeBackup(factor.code)) };
  return { method: "email", hash: hmac("email-code", factor.code.replace(/\s/g, "")) };
}

type Me = { userId: Id<"users">; sessionId: Id<"authSessions">; email: string; isAdmin: boolean; passkeys: StoredKey[]; totp: { secret: string } | null };

async function me(ctx: ActionCtx): Promise<Me> {
  const who = await ctx.runQuery(internal.security.context, {});
  if (!who) throw new ConvexError("Musisz być zalogowany.");
  return who;
}

// --- Drugi krok przy logowaniu i ponowne potwierdzenie ---

export const passkeyOptions = action({
  args: {},
  handler: async (ctx): Promise<PublicKeyCredentialRequestOptionsJSON> => {
    const who = await me(ctx);
    if (!who.isAdmin || who.passkeys.length === 0) throw new ConvexError("Na tym koncie nie ma jeszcze skanu twarzy.");
    return await loginOptions(ctx, "login", who.sessionId, who.passkeys);
  },
});

export const verify = action({
  args: { factor: factorV, deviceId: v.string(), device: v.string() },
  handler: async (ctx, { factor, deviceId, device }): Promise<Result> => {
    const who = await me(ctx);
    if (!who.isAdmin) return fail("Brak uprawnień.");
    const deviceHash = deviceKey(deviceId) ?? "";
    if (isShortCode(factor) && !(await ctx.runMutation(internal.security.reserveSecondStep, { userId: who.userId, deviceHash }))) return fail(LIMIT);
    const proof = await checkFactor(ctx, who, factor, "login", who.sessionId);
    const ok =
      proof !== null &&
      (await ctx.runMutation(internal.security.completeSecondStep, { proof, deviceHash, device: device.slice(0, 60) }));
    return ok ? { ok: true } : fail(factor.method === "passkey" ? "Nie udało się potwierdzić. Spróbuj jeszcze raz." : BAD);
  },
});

// --- Kody z maila ---

type Sent = { ok: true; trialCode: string | null } | { ok: false; error: string };

async function sendCode(purpose: "second" | "verify" | "reset", to: string, code: string): Promise<Sent> {
  if (isTrial()) return { ok: true, trialCode: code };
  const idempotencyKey = `code-${randomBytes(12).toString("hex")}`;
  for (let i = 0; i < 2; i++) {
    const r = await sendViaResend({ to, ...codeMail(purpose, code), idempotencyKey });
    if (r.ok) return { ok: true, trialCode: null };
    if (!r.retryable) break;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return fail("Nie udało się wysłać maila. Użyj innego sposobu albo spróbuj za chwilę.");
}
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

export const sendEmailCode = action({
  args: { purpose: v.union(v.literal("second"), v.literal("verify")), deviceId: v.optional(v.string()) },
  handler: async (ctx, { purpose, deviceId }): Promise<Sent> => {
    const code = newCode();
    const to = await ctx.runMutation(internal.security.issueEmailCode, { purpose, hash: hmac("email-code", code), deviceHash: deviceKey(deviceId) });
    if (!to) return fail("Wysłano już kilka kodów. Spróbuj ponownie za godzinę albo użyj innego sposobu.");
    return await sendCode(purpose, to, code);
  },
});

export const verifyEmail = action({
  args: { code: v.string() },
  handler: async (ctx, { code }): Promise<Result> => {
    const ok = await ctx.runMutation(internal.security.completeEmailVerification, { hash: hmac("email-code", code.replace(/\s/g, "")) });
    return ok ? { ok: true } : fail(BAD);
  },
});

// --- Dodawanie metod (świeże, mocne potwierdzenie — sprawdzane w bazie) ---

export const passkeyRegisterOptions = action({
  args: {},
  handler: async (ctx): Promise<PublicKeyCredentialCreationOptionsJSON> => {
    await ctx.runQuery(internal.security.assertFactorChange, {});
    const who = await me(ctx);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rp().rpID,
      userID: new Uint8Array(Buffer.from(who.userId)),
      userName: who.email,
      userDisplayName: who.email,
      attestationType: "none",
      timeout: SCAN_MS,
      excludeCredentials: who.passkeys.map((k) => ({ id: k.credentialId, transports: k.transports as Transports })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    await ctx.runMutation(internal.security.startChallenge, { kind: "register", ref: who.sessionId, challenge: options.challenge });
    return options;
  },
});

export const passkeyRegister = action({
  args: { response: v.any(), name: v.string() },
  handler: async (ctx, { response, name }): Promise<Result> => {
    const who = await me(ctx);
    const expectedChallenge = await ctx.runMutation(internal.security.takeChallenge, { kind: "register", ref: who.sessionId });
    if (!expectedChallenge) return fail("Minął czas na dodanie urządzenia. Spróbuj ponownie.");
    const { rpID, origins } = rp();
    let info;
    try {
      const r = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge,
        expectedOrigin: origins,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
      info = r.verified ? r.registrationInfo : null;
    } catch {
      info = null;
    }
    if (!info) return fail("Nie udało się dodać tego urządzenia.");
    await ctx.runMutation(internal.security.addPasskey, {
      credentialId: info.credential.id,
      publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
      counter: info.credential.counter,
      transports: info.credential.transports ?? [],
      name: name.trim().slice(0, 40) || "Telefon",
    });
    return { ok: true };
  },
});

export const totpStart = action({
  args: {},
  handler: async (ctx): Promise<{ secret: string; uri: string }> => {
    const who = await me(ctx);
    const secret = randomBytes(20);
    await ctx.runMutation(internal.security.putTotp, { secret: encrypt(secret) });
    const text = base32(secret);
    const uri = `otpauth://totp/${encodeURIComponent(RP_NAME)}:${encodeURIComponent(who.email)}?secret=${text}&issuer=${encodeURIComponent(RP_NAME)}`;
    return { secret: text, uri };
  },
});

export const totpConfirm = action({
  args: { code: v.string() },
  handler: async (ctx, { code }): Promise<Result> => {
    const who = await me(ctx);
    const stored = await ctx.runQuery(internal.security.pendingTotp, {});
    if (!stored) return fail("Zacznij dodawanie aplikacji od początku.");
    if (!(await ctx.runMutation(internal.security.reserveSecondStep, { userId: who.userId, setup: true }))) return fail(LIMIT);
    const step = matchTotp(decrypt(stored), code.replace(/\s/g, ""));
    if (step === null) return fail("Kod się nie zgadza. Sprawdź, czy telefon ma automatycznie ustawioną godzinę.");
    await ctx.runMutation(internal.security.confirmTotp, { step });
    return { ok: true };
  },
});

// Zwraca kody jeden jedyny raz — w bazie zostają tylko skróty.
export const backupGenerate = action({
  args: {},
  handler: async (ctx): Promise<string[]> => {
    const codes = Array.from({ length: 10 }, () => base32(randomBytes(7)).slice(0, 10));
    await ctx.runMutation(internal.security.putBackupCodes, { hashes: codes.map((c) => hmac("backup", c)) });
    return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
  },
});

// --- Reset hasła (bez zalogowania) ---

export const resetRequest = action({
  args: { email: v.string(), deviceId: v.optional(v.string()) },
  handler: async (ctx, { email, deviceId }): Promise<{ request: string; trialCode: string | null }> => {
    const code = newCode();
    const request = randomBytes(16).toString("base64url"); // kod działa tylko z tą prośbą
    const to = await ctx.runMutation(internal.security.issueResetCode, {
      email: email.trim().toLowerCase(),
      hash: hmac("email-code", code),
      ref: request,
      deviceHash: deviceKey(deviceId),
    });
    // Odpowiedź jest zawsze taka sama — nie zdradza, czy konto istnieje.
    if (!to) return { request, trialCode: null };
    const r = await sendCode("reset", to, code);
    return { request, trialCode: r.ok ? r.trialCode : null };
  },
});

type Opened =
  | { ok: true; ticket: string; needsSecond: boolean; methods: { passkey: number; totp: boolean; backup: number } }
  | { ok: false; error: string };

export const resetOpen = action({
  args: { email: v.string(), request: v.string(), code: v.string() },
  handler: async (ctx, { email, request, code }): Promise<Opened> => {
    const ticket = randomBytes(32).toString("base64url");
    const r = await ctx.runMutation(internal.security.openResetTicket, {
      email: email.trim().toLowerCase(),
      ref: request,
      codeHash: hmac("email-code", code.replace(/\s/g, "")),
      tokenHash: sha256(ticket),
    });
    return r ? { ok: true, ticket, ...r } : fail(BAD);
  },
});

export const resetPasskeyOptions = action({
  args: { ticket: v.string() },
  handler: async (ctx, { ticket }): Promise<PublicKeyCredentialRequestOptionsJSON> => {
    const ref = sha256(ticket);
    const who = await ctx.runQuery(internal.security.resetContext, { tokenHash: ref });
    if (!who || who.passkeys.length === 0) throw new ConvexError("Minął czas. Zacznij od początku.");
    return await loginOptions(ctx, "reset", ref, who.passkeys);
  },
});

export const resetFinish = action({
  args: { ticket: v.string(), password: v.string(), factor: v.optional(factorV), deviceId: v.optional(v.string()) },
  handler: async (ctx, { ticket, password, factor, deviceId }): Promise<Result> => {
    const ref = sha256(ticket);
    const who = await ctx.runQuery(internal.security.resetContext, { tokenHash: ref });
    if (!who) return fail("Minął czas. Zacznij od początku.");
    const min = who.isAdmin ? 12 : 8;
    if (password.length < min) return fail(`Hasło musi mieć co najmniej ${min} znaków.`);
    let proof: Proof | undefined;
    if (who.needsSecond) {
      if (!factor) return fail("Potwierdź drugim krokiem.");
      if (isShortCode(factor) && !(await ctx.runMutation(internal.security.reserveSecondStep, { userId: who.userId, deviceHash: deviceKey(deviceId) }))) return fail(LIMIT);
      proof = (await checkFactor(ctx, who, factor, "reset", ref)) ?? undefined;
      if (!proof) return fail(factor.method === "passkey" ? "Nie udało się potwierdzić. Spróbuj jeszcze raz." : BAD);
    }
    if (!(await ctx.runMutation(internal.security.completeReset, { tokenHash: ref, proof }))) return fail(BAD);
    await modifyAccountCredentials(ctx, { provider: "password", account: { id: who.email, secret: password } });
    await ctx.runMutation(internal.security.finishReset, { userId: who.userId, method: proof?.method ?? (who.isAdmin ? "zgoda z CLI" : "mail") });
    return { ok: true };
  },
});
