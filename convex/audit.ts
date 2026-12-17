import { query, MutationCtx } from "./_generated/server";
import { paginationOptsValidator } from "convex/server";
import { Doc } from "./_generated/dataModel";
import { requireFinance } from "./lib";

// Rejestr operacji. Wpis powstaje w tej samej transakcji co zmiana, więc nie da się zmienić danych bez śladu.
// Nie zapisywać: haseł, kodów, tytułów przelewów, nadawców ani kwot.
// Uwaga: błąd (throw) cofa całą mutację razem z wpisem — odmowę trzeba zwrócić jako wynik, nie rzucić.
export async function logAudit(
  ctx: MutationCtx,
  e: { user?: Doc<"users"> | null; action: string; result?: "ok" | "denied"; target?: string; details?: string },
) {
  await ctx.db.insert("auditLog", {
    actorId: e.user?._id,
    actor: e.user ? (e.user.email ?? "?") : "CLI",
    action: e.action,
    result: e.result ?? "ok",
    target: e.target,
    details: e.details?.slice(0, 300),
  });
}

// Pełny rejestr dla Oli i operatora (najnowsze na górze).
export const list = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    await requireFinance(ctx);
    return await ctx.db.query("auditLog").order("desc").paginate(paginationOpts);
  },
});
