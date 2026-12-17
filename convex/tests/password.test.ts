import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import { addStaff, errorOf, login, start, T } from "./test.helpers";

const signIn = (t: T, email: string, password: string, flow: "signIn" | "signUp") =>
  t.action(api.auth.signIn, { provider: "password", params: { email, password, flow } });
const GOOD = "prawidlowe-haslo-1";

describe("hasło", () => {
  test("limitu prób nie da się ominąć przez rejestrację", async () => {
    const t = start();
    expect((await signIn(t, "ola@test.example", GOOD, "signUp")).tokens).toBeTruthy();
    for (let i = 0; i < 12; i++) expect(await errorOf(signIn(t, "ola@test.example", `zle-haslo-${i}`, "signUp"))).not.toBe("");
    // Limit wyczerpany: nawet dobre hasło nie przejdzie żadną ze ścieżek.
    expect(await errorOf(signIn(t, "ola@test.example", GOOD, "signUp"))).not.toBe("");
    expect(await errorOf(signIn(t, "ola@test.example", GOOD, "signIn"))).not.toBe("");
  });

  test("logowania i nieudane próby personelu są w rejestrze, rodziców — nie", async () => {
    const t = start();
    await signIn(t, "ola@test.example", GOOD, "signUp");
    await signIn(t, "rodzic@test.example", GOOD, "signUp");
    await t.mutation(internal.staff.firstAdmin, { email: "ola@test.example" });
    await signIn(t, "ola@test.example", GOOD, "signIn");
    await errorOf(signIn(t, "ola@test.example", "zle-haslo-123", "signIn"));
    await errorOf(signIn(t, "rodzic@test.example", "zle-haslo-123", "signIn"));
    const log = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(log.map((l) => [l.actor, l.action, l.result])).toEqual([
      ["CLI", "staff.firstAdmin", "ok"],
      ["ola@test.example", "login.password", "ok"],
      ["ola@test.example", "login.password", "denied"],
    ]);
    expect(JSON.stringify(log)).not.toContain("haslo");
  });
});

describe("reset hasła", () => {
  async function open(t: T, email: string) {
    const { trialCode, request } = await t.action(api.securityNode.resetRequest, { email });
    const r = await t.action(api.securityNode.resetOpen, { email, request, code: trialCode! });
    if (!r.ok) throw new Error(r.error);
    return r;
  }

  test("rodzic: wystarczy mail; stare hasło i sesje przestają działać", async () => {
    const t = start();
    await signIn(t, "rodzic@test.example", GOOD, "signUp");
    const r = await open(t, "Rodzic@test.example");
    expect(r.needsSecond).toBe(false);
    expect(await t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "nowe-haslo-123" })).toEqual({ ok: true });
    expect(await t.run((ctx) => ctx.db.query("authSessions").collect())).toEqual([]);
    expect(await errorOf(signIn(t, "rodzic@test.example", GOOD, "signIn"))).not.toBe("");
    expect((await signIn(t, "rodzic@test.example", "nowe-haslo-123", "signIn")).tokens).toBeTruthy();
    expect(await t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "jeszcze-inne-1" })).toMatchObject({ ok: false });
  });

  test("personel: sam mail nie wystarczy, potrzebny kod zapasowy, aplikacja albo skan", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const r = await open(t, "ola@test.example");
    expect(r.needsSecond).toBe(true);
    const finish = (factor?: { method: "backup" | "email"; code: string }, password = "nowe-dlugie-haslo") =>
      t.action(api.securityNode.resetFinish, { ticket: r.ticket, password, factor });
    expect(await finish()).toMatchObject({ ok: false });
    expect(await finish({ method: "email", code: "123456" })).toMatchObject({ ok: false });
    expect(await finish({ method: "backup", code: "AAAAA-AAAAA" })).toMatchObject({ ok: false });
    expect(await finish({ method: "backup", code: ola.backup[1] }, "krotkie1")).toMatchObject({ ok: false, error: expect.stringContaining("12") });
    expect(await finish({ method: "backup", code: ola.backup[1] })).toEqual({ ok: true });
    expect((await signIn(t, "ola@test.example", "nowe-dlugie-haslo", "signIn")).tokens).toBeTruthy();
    expect(await ola.as.query(api.security.status, {})).toBeNull();
  });

  test("odpowiedź nie zdradza, czy konto istnieje; kod zgaduje się najwyżej 5 razy", async () => {
    const t = start();
    expect(await t.action(api.securityNode.resetRequest, { email: "nikt@test.example" })).toMatchObject({ trialCode: null, request: expect.any(String) });
    await signIn(t, "rodzic@test.example", GOOD, "signUp");
    const { trialCode, request } = await t.action(api.securityNode.resetRequest, { email: "rodzic@test.example" });
    const bad = trialCode === "111111" ? "222222" : "111111";
    for (let i = 0; i < 5; i++) expect(await t.action(api.securityNode.resetOpen, { email: "rodzic@test.example", request, code: bad })).toMatchObject({ ok: false });
    expect(await t.action(api.securityNode.resetOpen, { email: "rodzic@test.example", request, code: trialCode! })).toMatchObject({ ok: false });
  });

  test("utrata telefonu i kodów: zgoda z CLI pozwala wrócić, ale finanse czekają na nową konfigurację", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    await t.mutation(internal.staff.recover, { email: "ola@test.example", reason: "rozmowa telefoniczna" });
    expect(await ola.as.query(api.security.status, {})).toBeNull();
    const r = await open(t, "ola@test.example");
    expect(r.needsSecond).toBe(false);
    expect(await t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "nowe-dlugie-haslo" })).toEqual({ ok: true });
    expect((await t.query(internal.staff.report, {}))[0]).toMatchObject({ finance: "owner", setUp: false });
    expect((await open(t, "ola@test.example")).needsSecond).toBe(true); // zgoda jest jednorazowa
  });
});

test("środowisko próbne nie włączy się, gdy jest klucz do wysyłki maili", async () => {
  const { isTrial } = await import("../securityMails");
  expect(isTrial()).toBe(true);
  process.env.RESEND_API_KEY = "x";
  expect(isTrial()).toBe(false);
  delete process.env.RESEND_API_KEY;
});

describe("obca osoba nie zablokuje Oli", () => {
  const email = "ola@test.example";
  const signInFrom = (t: T, password: string, deviceId?: string) =>
    t.action(api.auth.signIn, { provider: "password", params: { email, password, flow: "signIn", ...(deviceId ? { deviceId } : {}) } });

  // Konto z prawdziwym hasłem, skonfigurowane na urządzeniu "komputer-oli".
  async function ola(t: T) {
    await signIn(t, email, GOOD, "signUp");
    const id = await t.run(async (ctx) => {
      const u = (await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).unique())!;
      await ctx.db.patch("users", u._id, { role: "admin" });
      await ctx.db.insert("staffMembers", { userId: u._id, role: "owner" });
      return u._id;
    });
    const { as } = await login(t, id);
    const sent = await as.action(api.securityNode.sendEmailCode, { purpose: "second", deviceId: "komputer-oli" });
    await as.action(api.securityNode.verify, { factor: { method: "email", code: sent.ok ? sent.trialCode! : "" }, deviceId: "komputer-oli", device: "Komputer" });
    const backup = await as.action(api.securityNode.backupGenerate, {});
    await as.mutation(api.security.confirmBackupCodes, {});
    return { id, as, backup };
  }
  async function attack(t: T) {
    for (let i = 0; i < 4; i++) {
      const r = await t.action(api.securityNode.resetRequest, { email });
      for (let k = 0; k < 5; k++) await t.action(api.securityNode.resetOpen, { email, request: r.request, code: "000000x" });
    }
    for (let i = 0; i < 12; i++) await errorOf(signInFrom(t, `zle-haslo-${i}`));
  }

  test("znane urządzenie loguje się i resetuje hasło mimo wyczerpanych limitów", async () => {
    const t = start();
    const o = await ola(t);
    await attack(t);
    expect(await errorOf(signInFrom(t, GOOD, "obce-urzadzenie"))).not.toBe("");
    expect((await signInFrom(t, GOOD, "komputer-oli")).tokens).toBeTruthy();
    const r = await t.action(api.securityNode.resetRequest, { email, deviceId: "komputer-oli" });
    expect(await t.action(api.securityNode.resetOpen, { email, request: r.request, code: r.trialCode! })).toMatchObject({ ok: true });
    expect(o.backup).toHaveLength(10);
  });

  test("cudza prośba o reset nie unieważnia kodu Oli", async () => {
    const t = start();
    await ola(t);
    const mine = await t.action(api.securityNode.resetRequest, { email });
    const foreign = await t.action(api.securityNode.resetRequest, { email });
    for (let k = 0; k < 6; k++) await t.action(api.securityNode.resetOpen, { email, request: foreign.request, code: "000000x" });
    expect(await t.action(api.securityNode.resetOpen, { email, request: foreign.request, code: mine.trialCode! })).toMatchObject({ ok: false });
    expect(await t.action(api.securityNode.resetOpen, { email, request: mine.request, code: mine.trialCode! })).toMatchObject({ ok: true });
  });

  test("znane urządzenie też ma limit haseł", async () => {
    const t = start();
    await ola(t);
    for (let i = 0; i < 25; i++) await errorOf(signInFrom(t, `zle-haslo-${i}`, "komputer-oli"));
    expect(await errorOf(signInFrom(t, GOOD, "komputer-oli"))).not.toBe("");
  });

  test("staff:recover zdejmuje wszystkie blokady", async () => {
    const t = start();
    await ola(t);
    await attack(t);
    await t.mutation(internal.staff.recover, { email, reason: "test" });
    expect((await signInFrom(t, GOOD)).tokens).toBeTruthy();
    const r = await open(t, email);
    expect(await t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "nowe-dlugie-haslo" })).toEqual({ ok: true });
  });

  test("osoba z wykradzionym hasłem nie blokuje kodu zapasowego ani resetu i nie wyloguje Oli", async () => {
    const t = start();
    const o = await ola(t);
    const thief = (await login(t, o.id)).as;
    for (let i = 0; i < 12; i++) await thief.action(api.securityNode.verify, { factor: { method: "email", code: "000000x" }, deviceId: "zlodziej", device: "x" });
    expect(await errorOf(thief.mutation(api.security.signOutEverywhere, {}))).toMatch(/drugim krokiem/);
    expect((await o.as.query(api.security.status, {}))!.staff!.verified).toBe(true);
    const mine = (await login(t, o.id)).as;
    expect(await mine.action(api.securityNode.verify, { factor: { method: "backup", code: o.backup[0] }, deviceId: "nowy-telefon", device: "x" })).toEqual({ ok: true });
    const r = await open(t, email);
    expect(await t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "nowe-dlugie-haslo", factor: { method: "backup", code: o.backup[1] } })).toEqual({ ok: true });
    expect(await thief.query(api.security.status, {})).toBeNull();
  });

  async function open(t: T, mail: string) {
    const q = await t.action(api.securityNode.resetRequest, { email: mail });
    const r = await t.action(api.securityNode.resetOpen, { email: mail, request: q.request, code: q.trialCode! });
    if (!r.ok) throw new Error(r.error);
    return r;
  }
});

test("sesja na stare hasło z chwili resetu nie przetrwa", async () => {
  const t = start();
  await signIn(t, "rodzic@test.example", GOOD, "signUp");
  const q = await t.action(api.securityNode.resetRequest, { email: "rodzic@test.example" });
  const r = await t.action(api.securityNode.resetOpen, { email: "rodzic@test.example", request: q.request, code: q.trialCode! });
  if (!r.ok) throw new Error();
  await Promise.all([
    t.action(api.securityNode.resetFinish, { ticket: r.ticket, password: "nowe-haslo-123" }),
    ...Array.from({ length: 4 }, () => errorOf(signIn(t, "rodzic@test.example", GOOD, "signIn"))),
  ]);
  await errorOf(signIn(t, "rodzic@test.example", GOOD, "signIn"));
  expect(await t.run((ctx) => ctx.db.query("authSessions").collect())).toEqual([]);
});

test("rejestracja odrzuca niepoprawny adres", async () => {
  expect(await errorOf(signIn(start(), "to-nie-jest-adres", GOOD, "signUp"))).not.toBe("");
});
