"use client";

import { FormEvent, useState } from "react";
import QRCode from "qrcode";
import { useAction, useMutation } from "convex/react";
import { api } from "@/convex/_generated/api";
import { A, btnPrimary, btnSecondary } from "@/components/admin/ui";
import { Icon } from "@/components/Icons";
import { useStepUp } from "./StepUp";
import { PhoneSteps, codeInput, errorBox } from "./FactorPicker";
import { deviceName, enrollFace, errText, isPhone } from "./client";

// Dodawanie sposobów logowania — używane w pierwszej konfiguracji i w zakładce „Bezpieczeństwo".

export function AddFaceButton({ onAdded, primary }: { onAdded?: () => void; primary?: boolean }) {
  const confirmed = useStepUp();
  const options = useAction(api.securityNode.passkeyRegisterOptions);
  const register = useAction(api.securityNode.passkeyRegister);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      const opts = await confirmed(() => options({}), { strong: true });
      if (!opts) return;
      const r = await enrollFace(opts, isPhone() ? "here" : "phone");
      if (!r.ok) return setError(r.error);
      const saved = await register({ response: r.response, name: isPhone() ? deviceName() : "Telefon (dodany kodem QR)" });
      if (!saved.ok) return setError(saved.error);
      onAdded?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, alignItems: primary ? "stretch" : "flex-start" }}>
      <button type="button" style={primary ? { ...btnPrimary, fontSize: 16, padding: "14px 18px", whiteSpace: "normal" } : btnSecondary} disabled={busy} onClick={add}>
        <Icon name="plus" size={17} /> {isPhone() ? (busy ? "Czekam na skan…" : "Dodaj skan twarzy lub palca") : busy ? "Czekam na telefon…" : "Dodaj mój telefon"}
      </button>
      {!isPhone() && <PhoneSteps />}
      <div role="alert">{error && <div style={errorBox}>{error}</div>}</div>
    </div>
  );
}

export function AddApp() {
  const confirmed = useStepUp();
  const start = useAction(api.securityNode.totpStart);
  const confirmCode = useAction(api.securityNode.totpConfirm);
  const [data, setData] = useState<{ secret: string; uri: string; qr: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function begin() {
    setError(null);
    try {
      const d = await confirmed(() => start({}), { strong: true });
      if (d) setData({ ...d, qr: await QRCode.toDataURL(d.uri, { margin: 1, width: 200 }) });
    } catch (e) {
      setError(errText(e));
    }
  }
  async function finish(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await confirmed(() => confirmCode({ code }), { strong: true });
      if (r && !r.ok) setError(r.error);
      else if (r) setData(null);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, alignItems: "flex-start" }}>
      {!data && <button type="button" style={btnSecondary} onClick={begin}><Icon name="plus" size={17} /> Dodaj aplikację z kodami</button>}
      {data && (
        <form onSubmit={finish} style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 360 }}>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>Zeskanuj kod w aplikacji, np. Google Authenticator. Na tym samym telefonie <a href={data.uri} style={{ color: A.navy, fontWeight: 700 }}>otwórz aplikację</a> lub przepisz klucz.</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={data.qr} alt="Kod QR do aplikacji z kodami" width={200} height={200} style={{ borderRadius: 12, border: `1px solid ${A.line}` }} />
          <code style={{ fontSize: 13, overflowWrap: "anywhere", color: A.grey }}>{data.secret.match(/.{1,4}/g)!.join(" ")}</code>
          <label htmlFor="totp-code" style={{ fontSize: 14, fontWeight: 600 }}>Wpisz 6 cyfr, które pokazuje aplikacja</label>
          <input id="totp-code" required inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={(e) => setCode(e.target.value)} style={codeInput} />
          <button type="submit" style={btnPrimary} disabled={busy || !code.trim()}>{busy ? "Sprawdzam…" : "Włącz"}</button>
        </form>
      )}
      <div role="alert">{error && <div style={errorBox}>{error}</div>}</div>
    </div>
  );
}

// Nowe kody działają dopiero po potwierdzeniu, że są zapisane (do tego czasu ważne są poprzednie).
export function BackupCodes({ label, onSaved }: { label: string; onSaved?: () => void }) {
  const confirmed = useStepUp();
  const generate = useAction(api.securityNode.backupGenerate);
  const confirmSaved = useMutation(api.security.confirmBackupCodes);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    }
  }
  const show = () => run(async () => {
    const c = await confirmed(() => generate({}), { strong: true });
    if (!c) return;
    setSaved(false);
    setCopied(false);
    setCodes(c);
  });
  const done = () => run(async () => {
    if ((await confirmed(() => confirmSaved({}), { strong: true })) === undefined) return;
    setCodes(null);
    onSaved?.();
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {!codes && (
        <button type="button" style={{ ...btnSecondary, alignSelf: "flex-start" }} onClick={show}>
          <Icon name="shield" size={17} /> {label}
        </button>
      )}
      {codes && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, maxWidth: 380, background: "#f2f6fa", borderRadius: 12, padding: 14, fontFamily: "ui-monospace, monospace", fontSize: 16, fontWeight: 700, textAlign: "center" }}>
            {codes.map((c) => <span key={c}>{c}</span>)}
          </div>
          <p style={{ margin: 0, fontSize: 14, color: A.grey, lineHeight: 1.55, textAlign: "left" }}>Każdy działa raz. Zapisz je na kartce albo w menedżerze haseł — nie w tym samym telefonie i nie w mailu. Nie pokażemy ich ponownie.</p>
          <button type="button" style={{ ...btnSecondary, alignSelf: "flex-start" }} onClick={() => run(async () => { await navigator.clipboard.writeText(codes.join("\n")); setCopied(true); })}>{copied ? "Skopiowano" : "Kopiuj kody"}</button>
          <label style={{ display: "flex", gap: 9, alignItems: "flex-start", fontSize: 14.5, textAlign: "left", cursor: "pointer" }}>
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} style={{ width: 18, height: 18, marginTop: 1 }} /> Kody są zapisane w bezpiecznym miejscu
          </label>
          <button type="button" style={{ ...btnPrimary, alignSelf: "flex-start" }} disabled={!saved} onClick={done}>Gotowe</button>
        </>
      )}
      <div role="alert">{error && <div style={errorBox}>{error}</div>}</div>
    </div>
  );
}

// Pierwsza konfiguracja: skan twarzy (można pominąć), potem obowiązkowe kody zapasowe.
export function FirstSetup({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<1 | 2>(1);
  const [added, setAdded] = useState(false);
  const title: React.CSSProperties = { fontSize: 23, color: A.navyDeep, margin: 0 };
  const text: React.CSSProperties = { color: A.grey, fontSize: 14.5, margin: 0, lineHeight: 1.55 };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, textAlign: "left" }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: A.grey }}>Krok {step} z 2</div>
      {step === 1 ? (
        <>
          <h1 className="font-fredoka" style={title}>Dodaj skan twarzy w telefonie</h1>
          <p style={text}>Przy kolejnym logowaniu po wpisaniu hasła wystarczy spojrzeć na telefon. Skan zostaje w telefonie — strona go nie dostaje.</p>
          <AddFaceButton primary onAdded={() => { setAdded(true); setStep(2); }} />
          <button type="button" onClick={() => setStep(2)} style={{ background: "none", border: "none", color: A.navy, fontWeight: 700, fontSize: 14, cursor: "pointer", textDecoration: "underline", fontFamily: "inherit" }}>Pomiń, dodam później</button>
        </>
      ) : (
        <>
          <h1 className="font-fredoka" style={title}>Zapisz kody zapasowe</h1>
          {added && <p style={{ ...text, color: "#1f7a52", fontWeight: 700 }}>Skan twarzy dodany. Został ostatni krok.</p>}
          <p style={text}>To 10 jednorazowych haseł awaryjnych. Użyjesz ich, gdy zgubisz telefon albo zapomnisz hasła. Na co dzień nie będą potrzebne.</p>
          <BackupCodes label="Pokaż moje kody" onSaved={onDone} />
        </>
      )}
    </div>
  );
}
