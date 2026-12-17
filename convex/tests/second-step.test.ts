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
