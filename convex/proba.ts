import { internalMutation, MutationCtx } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import { isTrial } from "./securityMails";
import { deleteAllFactors, deleteAllSessions } from "./security";

// Zmyślone dane dla środowiska próbnego (osobny projekt Convex). Na żywej bazie odmawia działania.
// npx convex run proba:fill
const KIDS = [
  ["Zosia Próbna", "rodzina1"], ["Staś Próbny", "rodzina1"], ["Lena Testowa", "rodzina2"],
  ["Franek Przykład", "rodzina3"], ["Hania Wzorcowa", "rodzina4"], ["Antek Fikcyjny", "rodzina5"],
];

export const fill = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (!isTrial()) throw new ConvexError("To nie jest środowisko próbne.");
    if ((await ctx.db.query("enrollments").take(1)).length) return "już wypełnione";
    const group = (await ctx.db.query("groups").withIndex("by_order").take(1))[0];
    if (!group) throw new ConvexError("Najpierw: npx convex run seed:run");
    for (const [i, [name, family]] of KIDS.entries()) {
      await ctx.db.insert("enrollments", {
        name, email: `${family}@proba.example`, isContinuing: i % 2 === 0, consentAt: Date.now(),
        status: "approved", assignedGroupId: group._id,
      });
    }
    await ctx.db.insert("enrollments", { name: "Nowe Zgłoszenie", email: "rodzina6@proba.example", isContinuing: false, status: "pending" });
    await pay(ctx, "rodzina1", [40000], 40000, ["Zosia Próbna", "Staś Próbny"]);
    await pay(ctx, "rodzina2", [10000], 22000, ["Lena Testowa"]);
    await pay(ctx, "rodzina3", [], 22000, ["Franek Przykład"]);
    await ctx.db.insert("paymentImports", { month: month(), coveredUntil: `${month()}-11`, transfersCount: 2 });
    return "ok";
  },
});

const month = () => new Date().toISOString().slice(0, 7);
async function pay(ctx: MutationCtx, family: string, amounts: number[], expected: number, children: string[]) {
  await ctx.db.insert("paymentRecords", {
    month: month(), family: `${family}@proba.example`, expected, children,
    transfers: amounts.map((amount) => ({ date: `${month()}-09`, amount })),
  });
}

// Tylko środowisko próbne: rola admina bez czekania na innego administratora.
// npx convex run proba:makeAdmin '{"email":"..."}'
export const makeAdmin = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    if (!isTrial()) throw new ConvexError("To nie jest środowisko próbne.");
    const user = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).unique();
    if (!user) throw new ConvexError("Nie ma takiego konta.");
    await ctx.db.patch("users", user._id, { role: "admin" });
    return "ok";
  },
});

// Tylko środowisko próbne: konto wraca do stanu sprzed konfiguracji (hasło bez zmian).
// npx convex run proba:startOver '{"email":"..."}'
export const startOver = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    if (!isTrial()) throw new ConvexError("To nie jest środowisko próbne.");
    const user = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).unique();
    if (!user) throw new ConvexError("Nie ma takiego konta.");
    await deleteAllFactors(ctx, user._id);
    await deleteAllSessions(ctx, user._id);
    return "ok";
  },
});
