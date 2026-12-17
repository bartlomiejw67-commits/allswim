/// <reference types="vite/client" />
import { createHmac, generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import { api } from "../_generated/api";
import { Id } from "../_generated/dataModel";
import schema from "../schema";

// Wszystkie dane w testach są zmyślone (domena .example nie istnieje).
export const modules = import.meta.glob("../**/*.ts");

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
process.env.JWT_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
process.env.JWKS = JSON.stringify({ keys: [{ use: "sig", ...publicKey.export({ format: "jwk" }) }] });
process.env.CONVEX_SITE_URL = "https://test.example";
process.env.SITE_URL = "https://test.example";
process.env.SECURITY_SECRET = "tylko-do-testow-tylko-do-testow-1234";
process.env.WEBAUTHN_RP_ID = "localhost";
process.env.WEBAUTHN_ORIGINS = "http://localhost:3000";
process.env.TRIAL_MODE = "1";
delete process.env.RESEND_API_KEY;

export const start = () => convexTest(schema, modules);
export type T = ReturnType<typeof start>;
export type As = ReturnType<T["withIdentity"]>;

export async function addUser(t: T, email: string, opts: { admin?: boolean; verified?: boolean } = {}) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      email,
      role: opts.admin ? "admin" : undefined,
      emailVerificationTime: opts.verified === false ? undefined : Date.now(),
    });
    await ctx.db.insert("authAccounts", { userId, provider: "password", providerAccountId: email, secret: "x" });
    return userId;
  });
}

// Zalogowany samym hasłem (sesja istnieje, drugiego kroku brak).
export async function login(t: T, userId: Id<"users">) {
  const sessionId = await t.run((ctx) => ctx.db.insert("authSessions", { userId, expirationTime: Date.now() + 30 * 86400_000 }));
  return { as: t.withIdentity({ subject: `${userId}|${sessionId}` }), sessionId };
}

export const DEVICE = { deviceId: "urzadzenie-1", device: "Testowy telefon" };

export async function emailStep(as: As) {
  const sent = await as.action(api.securityNode.sendEmailCode, { purpose: "second" });
  if (!sent.ok) throw new Error(sent.error);
  return await as.action(api.securityNode.verify, { factor: { method: "email", code: sent.trialCode! }, ...DEVICE });
}

// Pełna konfiguracja: admin po drugim kroku, z kodami zapasowymi; opcjonalnie z dostępem do finansów.
export async function addStaff(t: T, email: string, finance?: "owner" | "operator") {
  const userId = await addUser(t, email, { admin: true });
  if (finance) await t.run((ctx) => ctx.db.insert("staffMembers", { userId, role: finance }));
  const { as, sessionId } = await login(t, userId);
  await emailStep(as);
  const backup = await as.action(api.securityNode.backupGenerate, {});
  await as.mutation(api.security.confirmBackupCodes, {});
  return { userId, sessionId, as, backup };
}

export function totp(secretBase32: string, atMs: number): string {
  const bits = [...secretBase32].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(atMs / 30_000), 4);
  const h = createHmac("sha1", secret).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
}

export async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const d = (e as { data?: unknown }).data;
    return typeof d === "string" ? d : d ? JSON.stringify(d) : String((e as Error).message);
  }
  return "";
}
