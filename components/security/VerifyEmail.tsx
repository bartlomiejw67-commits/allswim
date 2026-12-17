"use client";

import { FormEvent, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { A, btnPrimary, card } from "@/components/admin/ui";
import { codeInput, errorBox, trialBox } from "./FactorPicker";
import { errText } from "./client";

// Konto rodzica: potwierdzenie adresu. Dopiero wtedy podpinamy zgłoszenia dzieci,
// żeby nikt obcy nie zobaczył ich po założeniu konta na cudzy e-mail.
export function VerifyEmail({ email, hasChildren, onVerified }: { email: string; hasChildren: boolean; onVerified: () => void }) {
  const sendCode = useAction(api.securityNode.sendEmailCode);
  const verify = useAction(api.securityNode.verifyEmail);
  const [sent, setSent] = useState(false);
  const [trial, setTrial] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(fn: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      if (!r.ok) setError(r.error);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  const send = () => run(async () => {
    const r = await sendCode({ purpose: "verify" });
    if (r.ok) { setSent(true); setTrial(r.trialCode); }
    return r;
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => { const r = await verify({ code }); if (r.ok) onVerified(); return r; });
  };

  return (
    <section style={{ ...card, marginTop: 18, borderColor: "#f3dcae", background: "#fffaf0" }}>
      <h2 className="font-fredoka" style={{ fontSize: 19, color: A.navyDeep, margin: "0 0 6px" }}>Potwierdź adres e-mail</h2>
      <p style={{ margin: "0 0 14px", fontSize: 14.5, color: A.grey, lineHeight: 1.55, overflowWrap: "anywhere" }}>{hasChildren ? `Konto działa jak dotąd. Potwierdź ${email} jednorazowym kodem, żeby kolejne zgłoszenia też się tu pojawiały.` : `Wyślemy kod na ${email}. Po jego wpisaniu pojawią się tu zgłoszenia wysłane z tego adresu.`}</p>
      {!sent ? (
        <button type="button" style={btnPrimary} disabled={busy} onClick={send}>{busy ? "Wysyłam…" : "Wyślij kod"}</button>
      ) : (
        <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 320 }}>
          {trial && <div style={trialBox}>Tryb próbny — mail nie został wysłany. Kod: <strong>{trial}</strong></div>}
          <label htmlFor="verify-code" style={{ fontSize: 14, fontWeight: 600 }}>6 cyfr z maila (ważne 10 minut)</label>
          <input id="verify-code" required autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={(e) => setCode(e.target.value)} style={codeInput} />
          <button type="submit" style={btnPrimary} disabled={busy || !code.trim()}>{busy ? "Sprawdzam…" : "Potwierdź"}</button>
        </form>
      )}
      <div role="alert" style={{ marginTop: error ? 10 : 0 }}>{error && <div style={errorBox}>{error}</div>}</div>
    </section>
  );
}
