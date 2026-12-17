import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import { addStaff, addUser, DEVICE, emailStep, errorOf, login, start, totp } from "./test.helpers";

afterEach(() => { vi.useRealTimers(); });
const freeze = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-11-11T10:00:00Z") });

test("wzorzec kodów z aplikacji zgadza się z RFC 6238", () => {
  // sekret "12345678901234567890", T=59 s → 94287082 (ostatnie 6 cyfr)
  expect(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000)).toBe("287082");
});

describe("kod z maila", () => {
  test("działa raz, tylko w swojej sesji, i otwiera finanse po konfiguracji", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const a = (await login(t, ola.userId)).as, b = (await login(t, ola.userId)).as;
    const sent = await a.action(api.securityNode.sendEmailCode, { purpose: "second" });
    const factor = { method: "email" as const, code: sent.ok ? sent.trialCode! : "" };
    expect(await b.action(api.securityNode.verify, { factor, ...DEVICE })).toMatchObject({ ok: false });
    expect(await a.action(api.securityNode.verify, { factor, ...DEVICE })).toEqual({ ok: true });
    expect(await a.action(api.securityNode.verify, { factor, ...DEVICE })).toMatchObject({ ok: false });
    expect((await a.query(api.payments.month, { month: "2026-11" })).rows).toEqual([]);
    expect(await a.mutation(api.security.authorizeExport, { what: "test.csv" })).toBe(true);
  });

  test("wygasa po 10 minutach", async () => {
    freeze();
    const t = start();
    const { as } = await login(t, await addUser(t, "ola@test.example", { admin: true }));
    const sent = await as.action(api.securityNode.sendEmailCode, { purpose: "second" });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    expect(await as.action(api.securityNode.verify, { factor: { method: "email", code: sent.ok ? sent.trialCode! : "" }, ...DEVICE })).toMatchObject({ ok: false });
  });

  test("po 5 błędnych próbach nawet dobry kod nie działa, a po 8 próbach jest blokada", async () => {
    const t = start();
    const { as } = await login(t, await addUser(t, "ola@test.example", { admin: true }));
    const sent = await as.action(api.securityNode.sendEmailCode, { purpose: "second" });
    const good = sent.ok ? sent.trialCode! : "";
    const bad = good === "111111" ? "222222" : "111111";
    const tryCode = (code: string) => as.action(api.securityNode.verify, { factor: { method: "email", code }, ...DEVICE });
    for (let i = 0; i < 5; i++) expect(await tryCode(bad)).toMatchObject({ ok: false });
    expect(await tryCode(good)).toMatchObject({ ok: false });
    await tryCode(bad);
    await tryCode(bad);
    const sent2 = await as.action(api.securityNode.sendEmailCode, { purpose: "second" });
    const blocked = await tryCode(sent2.ok ? sent2.trialCode! : "");
    expect(blocked).toMatchObject({ ok: false, error: expect.stringContaining("Za dużo prób") });
  });

  test("równoległe zgadywanie nie omija limitu", async () => {
    const t = start();
    const { as } = await login(t, await addUser(t, "ola@test.example", { admin: true }));
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      as.action(api.securityNode.verify, { factor: { method: "email", code: String(100000 + i) }, ...DEVICE })));
    expect(results.filter((r) => !r.ok && !r.error.includes("Za dużo"))).toHaveLength(8);
  });

  test("najwyżej 5 kodów na godzinę", async () => {
    const t = start();
    const { as } = await login(t, await addUser(t, "ola@test.example", { admin: true }));
    for (let i = 0; i < 5; i++) expect(await as.action(api.securityNode.sendEmailCode, { purpose: "second" })).toMatchObject({ ok: true });
    expect(await as.action(api.securityNode.sendEmailCode, { purpose: "second" })).toMatchObject({ ok: false });
  });

  test("nie pozwala zmieniać zabezpieczeń po konfiguracji", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    expect(await errorOf(ola.as.action(api.securityNode.backupGenerate, {}))).toMatch(/kod z maila nie wystarczy/);
    expect(await errorOf(ola.as.action(api.securityNode.passkeyRegisterOptions, {}))).toMatch(/kod z maila nie wystarczy/);
  });

  test("rodzic nie dostanie kodu do panelu", async () => {
    const t = start();
    const { as } = await login(t, await addUser(t, "rodzic@test.example"));
    expect(await as.action(api.securityNode.sendEmailCode, { purpose: "second" })).toMatchObject({ ok: false });
    expect(await errorOf(as.action(api.securityNode.backupGenerate, {}))).toMatch(/Brak uprawnień/);
  });
});

describe("kod zapasowy i aplikacja", () => {
  test("kod zapasowy działa raz i w dowolnym zapisie", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const { as } = await login(t, ola.userId);
    const factor = { method: "backup" as const, code: ` ${ola.backup[0].toLowerCase().replace("-", " ")} ` };
    expect(await as.action(api.securityNode.verify, { factor, ...DEVICE })).toEqual({ ok: true });
    const other = (await login(t, ola.userId)).as;
    expect(await other.action(api.securityNode.verify, { factor, ...DEVICE })).toMatchObject({ ok: false });
    expect((await as.query(api.security.status, {}))!.staff!.methods.backup).toBe(9);
  });

  test("ten sam kod z aplikacji nie zadziała drugi raz; sekret w bazie jest zaszyfrowany", async () => {
    freeze();
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    await ola.as.action(api.securityNode.verify, { factor: { method: "backup", code: ola.backup[0] }, ...DEVICE });
    const { secret } = await ola.as.action(api.securityNode.totpStart, {});
    expect(await ola.as.action(api.securityNode.totpConfirm, { code: totp(secret, Date.now()) })).toEqual({ ok: true });
    const stored = await t.run((ctx) => ctx.db.query("totpFactors").first());
    expect(stored!.secret).not.toContain(secret);
    const { as } = await login(t, ola.userId);
    const verify = () => as.action(api.securityNode.verify, { factor: { method: "totp", code: totp(secret, Date.now()) }, ...DEVICE });
    expect(await verify()).toMatchObject({ ok: false }); // kod użyty już przy dodawaniu
    vi.setSystemTime(Date.now() + 30_000);
    expect(await verify()).toEqual({ ok: true });
    expect(await verify()).toMatchObject({ ok: false });
  });

  test("podrobiona odpowiedź skanu twarzy jest odrzucana", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    await t.run((ctx) => ctx.db.insert("passkeys", { userId: ola.userId, credentialId: "abc", publicKey: "abc", counter: 0, transports: [], name: "Telefon" }));
    const { as } = await login(t, ola.userId);
    await as.action(api.securityNode.passkeyOptions, {});
    const response = { id: "abc", rawId: "abc", type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: "e30", authenticatorData: "AAAA", signature: "AAAA" } };
    expect(await as.action(api.securityNode.verify, { factor: { method: "passkey", response }, ...DEVICE })).toMatchObject({ ok: false });
  });
});

describe("czas sesji", () => {
  test("po 10 minutach potrzebne nowe potwierdzenie, po 12 godzinach pełne logowanie", async () => {
    freeze();
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const begin = Date.now();
    vi.setSystemTime(begin + 10 * 60_000 + 1);
    expect(await errorOf(ola.as.mutation(api.security.authorizeExport, { what: "x" }))).toMatch(/FRESH_REQUIRED/);
    expect((await ola.as.query(api.payments.month, { month: "2026-11" })).rows).toEqual([]);
    vi.setSystemTime(begin + 11 * 3600_000);
    await emailStep(ola.as); // potwierdzenie nie przedłuża 12 godzin
    expect(await ola.as.mutation(api.security.authorizeExport, { what: "x" })).toBe(true);
    vi.setSystemTime(begin + 12 * 3600_000 + 1);
    expect(await errorOf(ola.as.query(api.payments.month, { month: "2026-11" }))).toMatch(/drugim krokiem/);
  });

  test("zaplanowana funkcja po 12 godzinach usuwa całe logowanie", async () => {
    freeze();
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    vi.advanceTimersByTime(12 * 3600_000 + 1000);
    await t.finishInProgressScheduledFunctions();
    expect(await ola.as.query(api.security.status, {})).toBeNull();
    expect(await t.run((ctx) => ctx.db.query("staffSessions").collect())).toEqual([]);
  });
});

test("wygasły wpis sesji nie psuje kolejnego logowania", async () => {
  freeze();
  const t = start();
  const ola = await addStaff(t, "ola@test.example", "owner");
  vi.setSystemTime(Date.now() + 12 * 3600_000 + 1); // zaplanowane usunięcie się nie wykonało
  await emailStep(ola.as);
  expect((await ola.as.query(api.security.status, {}))!.staff!.verified).toBe(true);
  expect(await t.run((ctx) => ctx.db.query("staffSessions").collect())).toHaveLength(1);
  await ola.as.mutation(api.security.signOutEverywhere, {});
});

describe("skan twarzy z prawdziwym podpisem", () => {
  const b64 = (b: Buffer) => b.toString("base64url");
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
  // Programowy „telefon": klucz P-256, podpisuje jak prawdziwe urządzenie.
  function phone() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const id = randomBytes(16);
    let counter = 0;
    const data = (flags: number, rpId: string, extra = Buffer.alloc(0)) => {
      const c = Buffer.alloc(4);
      c.writeUInt32BE(++counter);
      return Buffer.concat([sha(rpId), Buffer.from([flags]), c, extra]);
    };
    const client = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin }));
    return {
      register(challenge: string) {
        const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(jwk.x!, "base64url"), Buffer.from("225820", "hex"), Buffer.from(jwk.y!, "base64url")]);
        const auth = data(0x45, "localhost", Buffer.concat([Buffer.alloc(16), Buffer.from([0, 16]), id, cose]));
        const attestation = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a068617574684461746158", "hex"), Buffer.from([auth.length]), auth]);
        return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(client("webauthn.create", challenge, "http://localhost:3000")), attestationObject: b64(attestation), transports: ["hybrid"] } };
      },
      sign(challenge: string, o: { origin?: string; rpId?: string; flags?: number } = {}) {
        const auth = data(o.flags ?? 0x05, o.rpId ?? "localhost");
        const cd = client("webauthn.get", challenge, o.origin ?? "http://localhost:3000");
        return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(cd), authenticatorData: b64(auth), signature: b64(sign("sha256", Buffer.concat([auth, sha(cd)]), privateKey)) } };
      },
    };
  }

  test("działa przy logowaniu i resecie; odrzuca obcą stronę, brak skanu i powtórkę", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    await ola.as.action(api.securityNode.verify, { factor: { method: "backup", code: ola.backup[0] }, ...DEVICE });
    const tel = phone();
    const reg = await ola.as.action(api.securityNode.passkeyRegisterOptions, {});
    expect(await ola.as.action(api.securityNode.passkeyRegister, { response: tel.register(reg.challenge), name: "Telefon" })).toEqual({ ok: true });

    const { as } = await login(t, ola.userId);
    const challenge = async () => (await as.action(api.securityNode.passkeyOptions, {})).challenge;
    const verify = (response: unknown) => as.action(api.securityNode.verify, { factor: { method: "passkey", response }, ...DEVICE });
    expect(await verify(tel.sign(await challenge(), { origin: "https://allswim.example" }))).toMatchObject({ ok: false });
    expect(await verify(tel.sign(await challenge(), { rpId: "allswim.example" }))).toMatchObject({ ok: false });
    expect(await verify(tel.sign(await challenge(), { flags: 0x01 }))).toMatchObject({ ok: false }); // obecność bez twarzy/palca
    expect(await verify(phone().sign(await challenge()))).toMatchObject({ ok: false });
    const good = tel.sign(await challenge());
    expect(await verify(good)).toEqual({ ok: true });
    expect(await verify(good)).toMatchObject({ ok: false });

    const q = await t.action(api.securityNode.resetRequest, { email: "ola@test.example" });
    const r = await t.action(api.securityNode.resetOpen, { email: "ola@test.example", request: q.request, code: q.trialCode! });
    if (!r.ok) throw new Error(r.error);
    const finish = (response: unknown) => t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "nowe-dlugie-haslo", factor: { method: "passkey", response } });
    expect(await finish(tel.sign(await challenge()))).toMatchObject({ ok: false }); // wyzwanie z logowania nie służy do resetu
    const opts = await t.action(api.securityNode.resetPasskeyOptions, { ticket: r.ticket });
    expect(await finish(tel.sign(opts.challenge))).toEqual({ ok: true });
  });
});

test("ten sam kod zapasowy użyty równolegle przechodzi dokładnie raz", async () => {
  const t = start();
  const ola = await addStaff(t, "ola@test.example", "owner");
  const sessions = await Promise.all(Array.from({ length: 5 }, () => login(t, ola.userId)));
  const results = await Promise.all(sessions.map(({ as }) => as.action(api.securityNode.verify, { factor: { method: "backup", code: ola.backup[0] }, ...DEVICE })));
  expect(results.filter((r) => r.ok)).toHaveLength(1);
});
