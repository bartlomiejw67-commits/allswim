import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import { addStaff, errorOf, start, T } from "./test.helpers";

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
    const { trialCode } = await t.action(api.securityNode.resetRequest, { email });
    const r = await t.action(api.securityNode.resetOpen, { email, code: trialCode! });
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
    expect(await t.action(api.securityNode.resetRequest, { email: "nikt@test.example" })).toEqual({ trialCode: null });
    await signIn(t, "rodzic@test.example", GOOD, "signUp");
    const { trialCode } = await t.action(api.securityNode.resetRequest, { email: "rodzic@test.example" });
    const bad = trialCode === "111111" ? "222222" : "111111";
    for (let i = 0; i < 5; i++) expect(await t.action(api.securityNode.resetOpen, { email: "rodzic@test.example", code: bad })).toMatchObject({ ok: false });
    expect(await t.action(api.securityNode.resetOpen, { email: "rodzic@test.example", code: trialCode! })).toMatchObject({ ok: false });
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
