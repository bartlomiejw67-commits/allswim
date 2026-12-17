import { convexAuth } from "@convex-dev/auth/server";
import { Password } from "@convex-dev/auth/providers/Password";
import { internal } from "./_generated/api";
import { ActionCtx, MutationCtx } from "./_generated/server";
import { logAudit } from "./audit";

// Logowanie e-mail + hasło. E-mail zawsze zapisywany i porównywany małymi literami,
// żeby „Kowalska@wp.pl" i „kowalska@wp.pl" były tym samym kontem (telefony często
// same zmieniają pierwszą literę na wielką).
// Uwaga: @convex-dev/auth nie może być starsze niż 0.0.99 — wcześniejsze wersje pozwalają
// zgadywać hasło bez limitu (GHSA-8294-qrgq-r2pw) i zmieniać cudze dokumenty (GHSA-579h-4cfp-fh53).
const normalizeEmail = (email: unknown) => String(email ?? "").trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Ten sam skrót urządzenia co w securityNode.ts (tu działa środowisko bez modułów Node).
async function deviceKey(deviceId: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceId.slice(0, 100)));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const password = Password({
  profile(params) {
    return { email: normalizeEmail(params.email) };
  },
});

// Nakładka: tylko logowanie i rejestracja (reset hasła ma osobną ścieżkę z drugim krokiem — securityNode.ts),
// jednakowy komunikat błędu i ślad w rejestrze po nieudanej próbie na konto personelu.
type Authorize = (params: Record<string, unknown>, ctx: ActionCtx) => Promise<unknown>;
const options = (password as unknown as { options: { authorize: Authorize } }).options;
const authorize = options.authorize;
options.authorize = async (params, ctx) => {
  if (params.flow !== "signIn" && params.flow !== "signUp") throw new Error("Nieobsługiwana operacja.");
  const email = normalizeEmail(params.email);
  if (params.flow === "signUp" && !EMAIL_RE.test(email)) throw new Error("Nie udało się utworzyć konta.");
  if (params.flow === "signIn" && typeof params.deviceId === "string") {
    await ctx.runMutation(internal.security.beforeKnownDeviceLogin, { email, deviceHash: await deviceKey(params.deviceId) });
  }
  try {
    return await authorize(params, ctx);
  } catch {
    await ctx.runMutation(internal.security.recordFailedPassword, { email });
    throw new Error(params.flow === "signIn" ? "Błędny e-mail lub hasło." : "Nie udało się utworzyć konta.");
  }
};

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [password],
  callbacks: {
    // Logowania personelu trafiają do rejestru (logowania rodziców — nie).
    async beforeSessionCreation(ctx, { userId }) {
      const mctx = ctx as unknown as MutationCtx;
      const user = await mctx.db.get("users", userId as never);
      if (user && "role" in user && user.role === "admin") await logAudit(mctx, { user, action: "login.password" });
    },
  },
});
