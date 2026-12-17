import { internalAction } from "./_generated/server";
import { v } from "convex/values";
import { build, sendViaResend, EmailContent } from "./emails";

// Maile bezpieczeństwa. Wysyłane bezpośrednio (nie przez emailOutbox), żeby kod nie został zapisany w bazie.

declare const process: { env: Record<string, string | undefined> };

// Środowisko próbne: kod pokazuje się na ekranie zamiast w mailu. Wymaga OBU warunków,
// więc na żywej stronie (która ma klucz Resend) nie da się tego włączyć przypadkiem.
export const isTrial = () => process.env.TRIAL_MODE === "1" && !process.env.RESEND_API_KEY;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const p = (html: string) => `<p style="font-size:14px">${html}</p>`;

// Kod jest tylko w treści, nie w temacie (temat widać na zablokowanym ekranie telefonu).
export function codeMail(purpose: "second" | "verify" | "reset", code: string): EmailContent {
  const title = { second: "Kod logowania do panelu", verify: "Potwierdź adres e-mail", reset: "Kod do zmiany hasła" }[purpose];
  return build(
    `${title} — ALL SWIM`,
    title,
    p("Wpisz ten kod na stronie allswim.pl. Jest ważny 10 minut i działa tylko raz.") +
      `<p style="font-size:30px;font-weight:800;letter-spacing:6px;margin:18px 0;color:#0f5b8f">${code}</p>` +
      p("Nikomu go nie podawaj. Nigdy nie prosimy o kod telefonicznie ani w wiadomości. Jeśli to nie Ty o niego prosisz, zignoruj tę wiadomość."),
  );
}

const NOTICE = {
  newDevice: { title: "Logowanie z nowego urządzenia", body: (w: string) => `Ktoś zalogował się na Twoje konto w panelu z nowego urządzenia: <strong>${w}</strong>.` },
  change: { title: "Zmiana zabezpieczeń konta", body: (w: string) => `Na Twoim koncie: <strong>${w}</strong>.` },
  export: { title: "Pobrano dane finansowe", body: (w: string) => `Z Twojego konta pobrano plik: <strong>${w}</strong>.` },
  password: { title: "Hasło zostało zmienione", body: () => "Hasło do Twojego konta zostało zmienione, a wszystkie urządzenia wylogowane." },
};

export const sendNotice = internalAction({
  args: {
    to: v.string(),
    kind: v.union(v.literal("newDevice"), v.literal("change"), v.literal("export"), v.literal("password")),
    what: v.string(),
  },
  handler: async (_ctx, { to, kind, what }) => {
    if (isTrial()) return null;
    const n = NOTICE[kind];
    const when = new Date().toLocaleString("pl-PL", { timeZone: "Europe/Warsaw", dateStyle: "long", timeStyle: "short" });
    const content = build(
      `${n.title} — ALL SWIM`,
      n.title,
      p(n.body(esc(what))) + p(when) + p("To nie Ty? Zmień hasło przez „Nie pamiętam hasła” na stronie logowania — to wyloguje wszystkie urządzenia."),
    );
    const idempotencyKey = `notice-${kind}-${crypto.randomUUID()}`;
    for (let i = 0; i < 3; i++) {
      const r = await sendViaResend({ to, ...content, idempotencyKey });
      if (r.ok || !r.retryable) break;
      await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
    }
    return null;
  },
});
