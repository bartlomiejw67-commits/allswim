"use client";

import { FormEvent, useState } from "react";
import Link from "next/link";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { A, btnPrimary, input, label } from "@/components/admin/ui";
import { FactorPicker, codeInput, errorBox, trialBox } from "@/components/security/FactorPicker";
import { deviceInfo, errText, Factor, Result } from "@/components/security/client";

type Ticket = { ticket: string; needsSecond: boolean; methods: { passkey: number; totp: boolean; backup: number } };
const wide: React.CSSProperties = { ...btnPrimary, width: "100%", fontSize: 16, padding: "13px 18px" };
const field: React.CSSProperties = { ...input, fontSize: 16, padding: "13px 14px" };

// Reset hasła: kod z maila → nowe hasło → (personel) potwierdzenie twarzą, aplikacją albo kodem zapasowym.
export default function ResetHasla() {
  const request = useAction(api.securityNode.resetRequest);
  const open = useAction(api.securityNode.resetOpen);
  const passkeyOptions = useAction(api.securityNode.resetPasskeyOptions);
  const finish = useAction(api.securityNode.resetFinish);

  const [step, setStep] = useState<"email" | "code" | "password" | "second" | "done">("email");
  const [email, setEmail] = useState("");
  const [requestId, setRequestId] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [trial, setTrial] = useState<string | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const min = ticket?.needsSecond ? 12 : 8;

  const on = (fn: () => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  async function save(factor?: Factor): Promise<Result> {
    const r = await finish({ ticket: ticket!.ticket, password, factor, deviceId: deviceInfo().deviceId });
    if (r.ok) setStep("done");
    return r;
  }

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "linear-gradient(170deg,#2f8fcf 0%,#0d5286 100%)", padding: 24 }}>
      <div style={{ width: "min(420px,100%)", background: "#fff", borderRadius: 28, boxShadow: "0 24px 60px rgba(8,50,80,0.35)", padding: "34px 30px" }}>
        <h1 className="font-fredoka" style={{ textAlign: "center", margin: "0 0 18px", fontSize: 25, fontWeight: 700, color: A.navy }}>{step === "done" ? "Hasło zmienione" : "Nowe hasło"}</h1>

        {step === "email" && (
          <form onSubmit={on(async () => { const r = await request({ email, deviceId: deviceInfo().deviceId }); setRequestId(r.request); setTrial(r.trialCode); setStep("code"); })} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div>
              <label htmlFor="reset-email" style={label}>E-mail konta</label>
              <input id="reset-email" type="email" required autoComplete="username" autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} style={field} />
            </div>
            <button type="submit" style={wide} disabled={busy}>{busy ? "Wysyłam…" : "Wyślij kod na maila"}</button>
          </form>
        )}

        {step === "code" && (
          <form onSubmit={on(async () => { const r = await open({ email, request: requestId, code }); if (!r.ok) { setError(r.error); return; } setTicket(r); setStep("password"); })} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <p style={{ margin: 0, fontSize: 14.5, color: A.grey, lineHeight: 1.55 }}>Jeśli konto {email} istnieje, kod jest już w drodze. Sprawdź też spam.</p>
            {trial && <div style={trialBox}>Tryb próbny — mail nie został wysłany. Kod: <strong>{trial}</strong></div>}
            <div>
              <label htmlFor="reset-code" style={label}>6 cyfr z maila (ważne 10 minut)</label>
              <input id="reset-code" required autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={(e) => setCode(e.target.value)} style={codeInput} />
            </div>
            <button type="submit" style={wide} disabled={busy || !code.trim()}>{busy ? "Sprawdzam…" : "Dalej"}</button>
          </form>
        )}

        {step === "password" && (
          <form onSubmit={on(async () => { if (ticket!.needsSecond) { setStep("second"); return; } const r = await save(); if (!r.ok) setError(r.error); })} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <input type="email" autoComplete="username" value={email} readOnly hidden />
            <div>
              <label htmlFor="reset-password" style={label}>Nowe hasło — min. {min} znaków</label>
              <input id="reset-password" type="password" required autoFocus minLength={min} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} style={field} />
            </div>
            <button type="submit" style={wide} disabled={busy}>{busy ? "Zapisuję…" : ticket!.needsSecond ? "Dalej" : "Zapisz hasło"}</button>
          </form>
        )}

        {step === "second" && ticket && (
          <>
            <p style={{ margin: "0 0 16px", fontSize: 14.5, color: A.grey, lineHeight: 1.55 }}>To konto ma dostęp do panelu, dlatego sam mail nie wystarczy. Potwierdź zmianę:</p>
            <FactorPicker methods={ticket.methods} passkeyOptions={() => passkeyOptions({ ticket: ticket.ticket })} submit={save} />
          </>
        )}

        {step === "done" && (
          <div style={{ textAlign: "center" }}>
            <p style={{ margin: "0 0 18px", fontSize: 14.5, color: A.grey }}>Wszystkie urządzenia zostały wylogowane.</p>
            <Link href="/login" style={{ ...wide, textDecoration: "none" }}>Zaloguj się</Link>
          </div>
        )}

        <div role="alert" style={{ marginTop: error ? 14 : 0 }}>{error && <div style={errorBox}>{error}</div>}</div>
        {step !== "done" && <div style={{ textAlign: "center", marginTop: 18 }}><Link href="/login" style={{ fontSize: 14, color: "#5a6b75", textDecoration: "none", fontWeight: 700 }}>← Wróć do logowania</Link></div>}
      </div>
    </div>
  );
}
