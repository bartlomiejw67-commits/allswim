import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import { addStaff, addUser, emailStep, errorOf, login, modules, start, T, As } from "./test.helpers";

// Funkcje celowo dostępne bez roli admina. Każda NOWA funkcja publiczna spoza tej listy
// jest automatycznie sprawdzana poniżej — zapomniana kontrola dostępu wywróci test.
const OPEN = new Set([
  "auth:signIn", "auth:signOut", "auth:isAuthenticated",
  "enrollments:recruitmentStatus", "enrollments:submit", "enrollments:myEnrollments", "enrollments:linkMine",
  "schedule:list", "schedule:mySchedule", "settings:get", "waitlist:join",
  "camps:list", "groups:list", "images:list", "images:listFeatured", "instructors:list", "levels:list", "pools:list", "prices:list", "regulations:list",
  "users:me", "users:updateProfile",
  "security:status", "security:overview", "security:signOutEverywhere",
  // Akcje drugiego kroku i resetu hasła mają własne testy (second-step, password).
  ...["passkeyOptions", "verify", "sendEmailCode", "verifyEmail", "passkeyRegisterOptions", "passkeyRegister", "totpStart", "totpConfirm", "backupGenerate", "resetRequest", "resetOpen", "resetPasskeyOptions", "resetFinish"].map((f) => `securityNode:${f}`),
]);

type Fn = { isPublic?: boolean; _handler?: (ctx: unknown, args: unknown) => Promise<unknown> };
async function guarded() {
  const out: { name: string; fn: Fn }[] = [];
  for (const [path, load] of Object.entries(modules)) {
    if (path.includes("_generated") || path.includes("test") || path.endsWith("http.ts") || path.endsWith("schema.ts")) continue;
    const file = path.replace("../", "").replace(".ts", "");
    for (const [key, fn] of Object.entries((await load()) as Record<string, Fn>)) {
      if (fn?.isPublic && !OPEN.has(`${file}:${key}`)) out.push({ name: `${file}:${key}`, fn });
    }
  }
  return out;
}
const PERMISSION = /Musisz być zalogowany|Brak uprawnień|drugim krokiem|Brak dostępu do finansów|dokończ konfigurację|FRESH_REQUIRED/;
// Wywołuje samą funkcję z pustymi argumentami: kontrola dostępu musi zadziałać przed czymkolwiek innym.
const call = (as: As | T, fn: Fn) => errorOf((as as T).run((ctx) => fn._handler!(ctx, {})));

describe("każda funkcja panelu", () => {
  beforeEach(() => { process.env.STAFF_MFA_REQUIRED = "1"; });
  afterEach(() => { delete process.env.STAFF_MFA_REQUIRED; });

  test("odmawia gościowi, rodzicowi i adminowi bez drugiego kroku", async () => {
    const t = start();
    const parent = (await login(t, await addUser(t, "rodzic@test.example"))).as;
    const halfAdmin = (await login(t, await addUser(t, "admin@test.example", { admin: true }))).as;
    const fns = await guarded();
    expect(fns.length).toBeGreaterThan(45);
    for (const { name, fn } of fns) {
      expect(await call(t, fn), `gość → ${name}`).toMatch(/Musisz być zalogowany/);
      expect(await call(parent, fn), `rodzic → ${name}`).toMatch(/Brak uprawnień/);
      expect(await call(halfAdmin, fn), `samo hasło → ${name}`).toMatch(/drugim krokiem|FRESH_REQUIRED/);
    }
  });

  test("finanse i rejestr: kolejny admin nie ma dostępu, Ola i operator mają", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const operator = await addStaff(t, "operator@test.example", "operator");
    const other = await addStaff(t, "nowy@test.example");
    for (const { name, fn } of await guarded()) {
      const finance = name.startsWith("payments:") || name === "audit:list" || name === "security:authorizeExport";
      if (finance) expect(await call(other.as, fn), `inny admin → ${name}`).toMatch(/Brak dostępu do finansów/);
      else expect(await call(other.as, fn), `inny admin → ${name}`).not.toMatch(PERMISSION);
      expect(await call(ola.as, fn), `Ola → ${name}`).not.toMatch(PERMISSION);
      // Operator po usuniętych sesjach (np. signOut) nie jest tu testowany — każda funkcja działa na tej samej sesji.
      expect(await call(operator.as, fn), `operator → ${name}`).not.toMatch(PERMISSION);
    }
  });
});

describe("wdrożenie nie odcina obecnych adminów", () => {
  test("dotychczasowy admin działa na samym haśle, dopóki nie skonfiguruje zabezpieczeń", async () => {
    const t = start();
    const { as } = await login(t, await addUser(t, "stary@test.example", { admin: true, verified: false }));
    expect(await as.query(api.enrollments.pendingCount, {})).toBe(0);
    expect((await as.query(api.payments.month, { month: "2026-11" })).rows).toEqual([]);
    await emailStep(as);
    await as.action(api.securityNode.backupGenerate, {});
    await as.mutation(api.security.confirmBackupCodes, {});
    const again = (await login(t, (await as.query(api.users.me, {}))!._id)).as;
    expect(await errorOf(again.query(api.enrollments.pendingCount, {}))).toMatch(/drugim krokiem/);
  });

  test("po nadaniu finansów pierwszej osobie płatności zamykają się dla pozostałych adminów", async () => {
    const t = start();
    const { as } = await login(t, await addUser(t, "stary@test.example", { admin: true }));
    await addUser(t, "ola@test.example", { admin: true });
    await t.mutation(internal.staff.grant, { email: "Ola@test.example ", role: "owner", reason: "test" });
    expect(await errorOf(as.query(api.payments.month, { month: "2026-11" }))).toMatch(/Brak dostępu do finansów/);
    expect(await as.query(api.enrollments.pendingCount, {})).toBe(0);
  });

  test("bez konfiguracji kodów zapasowych finanse są zamknięte nawet dla Oli", async () => {
    const t = start();
    const id = await addUser(t, "ola@test.example", { admin: true });
    await t.run((ctx) => ctx.db.insert("staffMembers", { userId: id, role: "owner" }));
    const { as } = await login(t, id);
    await emailStep(as);
    expect(await errorOf(as.query(api.payments.month, { month: "2026-11" }))).toMatch(/dokończ konfigurację/);
  });
});

describe("konta", () => {
  test("role zmieniają tylko Ola i operator; inny admin usuwa najwyżej konta rodziców", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const other = await addStaff(t, "nowy@test.example");
    const parent = await addUser(t, "rodzic@test.example");
    const unverified = await addUser(t, "obcy@test.example", { verified: false });
    const operator = await addStaff(t, "operator@test.example", "operator");
    const third = await addStaff(t, "trzeci@test.example");
    // inny admin
    for (const userId of [ola.userId, parent, third.userId]) {
      expect(await errorOf(other.as.mutation(api.users.setRole, { userId, role: "admin" }))).toMatch(/tylko właścicielka/);
    }
    expect(await errorOf(other.as.mutation(api.users.remove, { userId: ola.userId }))).toMatch(/chronione/);
    expect(await errorOf(other.as.mutation(api.users.remove, { userId: third.userId }))).toMatch(/tylko właścicielka/);
    // Ola i operator — poza sobą nawzajem i kontami bez potwierdzonego adresu
    expect(await errorOf(operator.as.mutation(api.users.setRole, { userId: ola.userId, role: "user" }))).toMatch(/chronione/);
    expect(await errorOf(ola.as.mutation(api.users.setRole, { userId: unverified, role: "admin" }))).toMatch(/potwierdzić swój adres/);
    await operator.as.mutation(api.users.setRole, { userId: parent, role: "admin" });
    await ola.as.mutation(api.users.remove, { userId: third.userId });
    await other.as.mutation(api.users.remove, { userId: unverified });
    await t.run(async (ctx) => {
      const s = await ctx.db.query("staffSessions").withIndex("by_userId", (q) => q.eq("userId", operator.userId)).unique();
      await ctx.db.patch("staffSessions", s!._id, { fresh: false });
    });
    expect(await errorOf(operator.as.mutation(api.users.setRole, { userId: parent, role: "user" }))).toMatch(/FRESH_REQUIRED/);
    const log = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(log.some((l) => l.action === "user.role" && l.actor === "operator@test.example" && l.target === "rodzic@test.example")).toBe(true);
  });

  test("odebrana rola i zakończona sesja działają od następnego wywołania", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const other = await addStaff(t, "nowy@test.example");
    await ola.as.mutation(api.users.setRole, { userId: other.userId, role: "user" });
    expect(await errorOf(other.as.query(api.enrollments.pendingCount, {}))).toMatch(/Musisz być zalogowany/);
    await ola.as.mutation(api.security.signOutEverywhere, {});
    expect(await errorOf(ola.as.query(api.payments.month, { month: "2026-11" }))).toMatch(/Musisz być zalogowany/);
  });

  test("nie da się usunąć ostatniej osoby z finansów; firstAdmin działa tylko raz", async () => {
    const t = start();
    await addStaff(t, "ola@test.example", "owner");
    expect(await errorOf(t.mutation(internal.staff.revoke, { email: "ola@test.example", reason: "test" }))).toMatch(/ostatnia osoba/);
    expect(await errorOf(t.mutation(internal.staff.firstAdmin, { email: "ola@test.example" }))).toMatch(/już istnieje/);
  });
});

describe("finanse bocznymi drogami", () => {
  test("inny admin nie zmieni numeru konta na stronie ani nie zobaczy, kto zalega", async () => {
    const t = start();
    const ola = await addStaff(t, "ola@test.example", "owner");
    const other = await addStaff(t, "nowy@test.example");
    await ola.as.mutation(api.settings.update, { paymentAccount: "PL00 TEST", heroLine1: "Cześć" });
    await t.run((ctx) => ctx.db.insert("emailOutbox", { to: "rodzic@test.example", kind: "paymentReminder", subject: "x", html: "x", status: "failed", attempts: 1, childName: "Testowe Dziecko" }));
    expect(await errorOf(other.as.mutation(api.settings.update, { paymentAccount: "PL99 OBCE" }))).toMatch(/Brak dostępu do finansów/);
    await other.as.mutation(api.settings.update, { paymentAccount: "PL00 TEST", heroLine1: "Witaj" }); // formularz wysyła wszystkie pola
    expect((await t.query(api.settings.get, {}))).toMatchObject({ paymentAccount: "PL00 TEST", heroLine1: "Witaj" });
    expect(await other.as.query(api.outbox.list, {})).toEqual([]);
    expect(await other.as.mutation(api.outbox.retryAllFailed, {})).toBe(0);
    expect(await ola.as.query(api.outbox.list, {})).toHaveLength(1);
    const log = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(log.filter((l) => l.action === "payment.settings").map((l) => [l.actor, l.details])).toEqual([["ola@test.example", "numer konta"]]);
    expect(JSON.stringify(log)).not.toContain("PL00");
  });
});

describe("dane dziecka", () => {
  const child = { name: "Testowe Dziecko", email: "rodzic@test.example", isContinuing: false, status: "approved" as const };

  test("rodzic, który miał konto przed zmianą, nadal widzi dzieci bez żadnego potwierdzania", async () => {
    process.env.STAFF_MFA_REQUIRED = "1";
    const t = start();
    const id = await addUser(t, "rodzic@test.example", { verified: false });
    await t.run(async (ctx) => {
      const groupId = await ctx.db.insert("groups", { name: "Delfinki", capacity: 6, order: 0 });
      const poolId = await ctx.db.insert("pools", { name: "Basen", order: 0 });
      await ctx.db.insert("scheduleEntries", { groupId, poolId, dayOfWeek: 1, startTime: "16:00", endTime: "16:45" });
      await ctx.db.insert("enrollments", { ...child, userId: id, assignedGroupId: groupId, publishedStatus: "approved", publishedGroupId: groupId });
      await ctx.db.insert("enrollments", { ...child, name: "Nowe Dziecko" }); // wysłane później bez logowania
    });
    const { as } = await login(t, id);
    expect((await as.query(api.enrollments.myEnrollments, {})).map((e) => e.name)).toEqual(["Testowe Dziecko"]);
    expect(await as.query(api.schedule.mySchedule, {})).toHaveLength(1);
    // Dopiero nowe zgłoszenie wysłane bez logowania czeka na potwierdzenie adresu.
    expect(await as.mutation(api.enrollments.linkMine, {})).toBe(0);
    delete process.env.STAFF_MFA_REQUIRED;
  });

  test("konto założone na cudzy e-mail nie zobaczy zgłoszenia, dopóki nie potwierdzi adresu", async () => {
    const t = start();
    await t.run((ctx) => ctx.db.insert("enrollments", child));
    const { as } = await login(t, await addUser(t, "rodzic@test.example", { verified: false }));
    expect(await as.mutation(api.enrollments.linkMine, {})).toBe(0);
    expect(await as.query(api.enrollments.myEnrollments, {})).toEqual([]);
    const sent = await as.action(api.securityNode.sendEmailCode, { purpose: "verify" });
    expect(await as.action(api.securityNode.verifyEmail, { code: "000000x" })).toMatchObject({ ok: false });
    expect(await as.action(api.securityNode.verifyEmail, { code: sent.ok ? sent.trialCode! : "" })).toEqual({ ok: true });
    expect(await as.mutation(api.enrollments.linkMine, {})).toBe(1);
  });
});
