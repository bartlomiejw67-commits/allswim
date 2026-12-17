"use client";

import { FormEvent, useState } from "react";
import { A, btnGhost, btnPrimary, input } from "@/components/admin/ui";
import { Icon } from "@/components/Icons";
import { Factor, Place, Result, errText, isPhone, passkeySupported, scanFace } from "./client";

type Method = Factor["method"];
const LABEL: Record<Method, string> = {
  passkey: "Skan twarzy lub palca",
  totp: "Kod z aplikacji",
  email: "Kod na maila",
  backup: "Kod zapasowy",
};

export const errorBox: React.CSSProperties = { fontSize: 14, fontWeight: 500, color: "#b4232a", background: "#fdeeee", border: "1px solid #f6d3d3", borderRadius: 12, padding: "10px 12px", textAlign: "left" };
export const trialBox: React.CSSProperties = { fontSize: 14, color: "#8a5c00", background: "#fff4e0", border: "1px solid #f3dcae", borderRadius: 12, padding: "10px 12px", textAlign: "left" };
export const codeInput: React.CSSProperties = { ...input, fontSize: 22, letterSpacing: "0.18em", textAlign: "center", padding: "12px 10px" };
const wide: React.CSSProperties = { ...btnPrimary, width: "100%", fontSize: 16, padding: "14px 18px", whiteSpace: "normal" };

// Co zrobić po kliknięciu na komputerze.
export function PhoneSteps() {
  return (
    <ol style={{ margin: 0, paddingLeft: 20, fontSize: 14, color: A.grey, lineHeight: 1.6, textAlign: "left" }}>
      <li>Na ekranie pojawi się kod QR.</li>
      <li>Zeskanuj go aparatem telefonu i potwierdź twarzą lub palcem.</li>
      <li>Bluetooth musi być włączony w telefonie i w komputerze.</li>
    </ol>
  );
}

// Wybór drugiego kroku: skan twarzy domyślnie, pozostałe sposoby jednym kliknięciem.
// Używany przy logowaniu, ponownym potwierdzeniu i resecie hasła.
export function FactorPicker({ methods, maskedEmail, passkeyOptions, sendEmail, submit }: {
  methods: { passkey: number; totp: boolean; backup: number };
  maskedEmail?: string;
  passkeyOptions: () => Promise<unknown>;
  sendEmail?: () => Promise<{ ok: true; trialCode: string | null } | { ok: false; error: string }>; // brak = mail niedozwolony
  submit: (f: Factor) => Promise<Result>;
}) {
  const available: Method[] = [];
  if (methods.passkey > 0 && passkeySupported()) available.push("passkey");
  if (methods.totp) available.push("totp");
  if (sendEmail) available.push("email");
  if (methods.backup > 0) available.push("backup");

  const [method, setMethod] = useState<Method | undefined>(available[0]);
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [trial, setTrial] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(fn: () => Promise<Result>) {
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
  const pick = (m: Method) => { setMethod(m); setCode(""); setError(null); };
  const scan = (place: Place) => run(async () => {
    const r = await scanFace(passkeyOptions, place);
    return r.ok ? await submit({ method: "passkey", response: r.response }) : r;
  });
  const send = () => run(async () => {
    const r = await sendEmail!();
    if (!r.ok) return r;
    setSent(true);
    setTrial(r.trialCode);
    return { ok: true };
  });
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    if (method && method !== "passkey") run(() => submit({ method, code }));
  };

  if (!method) return <div style={errorBox}>Na tym koncie nie ma innego sposobu potwierdzenia. Skontaktuj się z opiekunem technicznym strony.</div>;

  const needsSending = method === "email" && !sent;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {method === "passkey" && (isPhone() ? (
        <button type="button" style={wide} disabled={busy} onClick={() => scan("here")}>
          <Icon name="user" size={19} /> {busy ? "Czekam na skan…" : "Użyj skanu twarzy lub palca"}
        </button>
      ) : (
        <>
          <button type="button" style={wide} disabled={busy} onClick={() => scan("phone")}>
            <Icon name="phone" size={19} /> {busy ? "Czekam na telefon…" : "Potwierdź telefonem"}
          </button>
          <PhoneSteps />
          <button type="button" disabled={busy} onClick={() => scan("here")} style={{ background: "none", border: "none", color: A.navy, fontSize: 13.5, cursor: "pointer", textDecoration: "underline", fontFamily: "inherit" }}>Mam klucz zapisany na tym komputerze</button>
        </>
      ))}

      {needsSending && (
        <>
          <button type="button" style={wide} disabled={busy} onClick={send}>
            <Icon name="mail" size={19} /> {busy ? "Wysyłam…" : "Wyślij kod na maila"}
          </button>
          {maskedEmail && <p style={{ margin: 0, fontSize: 13.5, color: A.grey }}>Kod przyjdzie na {maskedEmail}.</p>}
        </>
      )}

      {method !== "passkey" && !needsSending && (
        <form onSubmit={confirm} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label htmlFor="second-code" style={{ fontSize: 14, fontWeight: 600, color: "#3e5361", textAlign: "left" }}>
            {method === "totp" ? "6 cyfr z aplikacji (np. Google Authenticator)" : method === "email" ? "6 cyfr z maila (ważne 10 minut)" : "Jeden z zapisanych kodów zapasowych"}
          </label>
          {trial && method === "email" && <div style={trialBox}>Tryb próbny — mail nie został wysłany. Kod: <strong>{trial}</strong></div>}
          <input
            id="second-code" autoFocus required value={code} onChange={(e) => setCode(e.target.value)} style={codeInput}
            inputMode={method === "backup" ? "text" : "numeric"} autoComplete={method === "backup" ? "off" : "one-time-code"}
            autoCapitalize="characters" spellCheck={false} maxLength={method === "backup" ? 14 : 8}
          />
          <button type="submit" style={wide} disabled={busy || !code.trim()}>{busy ? "Sprawdzam…" : "Potwierdź"}</button>
          {method === "email" && <button type="button" style={{ ...btnGhost, alignSelf: "center" }} disabled={busy} onClick={send}>Wyślij nowy kod</button>}
        </form>
      )}

      <div role="alert">{error && <div style={errorBox}>{error}</div>}</div>

      {available.length > 1 && (
        <div style={{ borderTop: `1px solid ${A.line}`, paddingTop: 14 }}>
          <div style={{ fontSize: 13.5, color: A.grey, marginBottom: 8 }}>Inny sposób:</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
            {available.filter((m) => m !== method).map((m) => (
              <button key={m} type="button" style={btnGhost} disabled={busy} onClick={() => pick(m)}>{LABEL[m]}</button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
