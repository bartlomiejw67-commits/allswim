"use client";

import { useState } from "react";
import { useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { useRouter } from "next/navigation";
import { api } from "@/convex/_generated/api";
import { A, btnDanger, btnGhost, card, pageDesc, pageTitle } from "@/components/admin/ui";
import { SecondStepForm, useStepUp } from "@/components/security/StepUp";
import { AddApp, AddFaceButton, BackupCodes } from "@/components/security/Methods";
import { errText } from "@/components/security/client";

const when = (ms: number) => new Date(ms).toLocaleString("pl-PL", { dateStyle: "medium", timeStyle: "short" });
const h2: React.CSSProperties = { fontSize: 19, color: A.navyDeep, margin: "0 0 4px" };
const sub: React.CSSProperties = { fontSize: 14, color: A.grey, margin: "0 0 14px", lineHeight: 1.55 };
const row: React.CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 0", borderTop: `1px solid ${A.line}` };

const ACTION: Record<string, string> = {
  "login.password": "Logowanie: hasło",
  "login.second": "Logowanie: drugi krok",
  "login.confirm": "Ponowne potwierdzenie",
  "session.signOutEverywhere": "Wylogowanie wszystkich urządzeń",
  "security.change": "Zmiana zabezpieczeń",
  "password.reset": "Zmiana hasła",
  "user.role": "Zmiana roli konta",
  "user.remove": "Usunięcie konta",
  "finance.export": "Pobranie danych finansowych",
  "payment.settings": "Zmiana danych do wpłat na stronie",
  publish: "Publikacja zmian",
  "staff.grant": "Nadanie dostępu do finansów",
  "staff.revoke": "Odebranie dostępu do finansów",
  "staff.recover": "Awaryjne odzyskiwanie dostępu",
  "staff.firstAdmin": "Utworzenie pierwszego administratora",
};

const METHOD: Record<string, string> = { passkey: "skan twarzy lub palca", totp: "kod z aplikacji", email: "kod z maila", backup: "kod zapasowy" };
const details = (d?: string) => d?.replace(/^(passkey|totp|email|backup)\b/, (m) => METHOD[m]);

export default function Bezpieczenstwo() {
  const staff = useQuery(api.security.status)?.staff;
  const data = useQuery(api.security.overview);
  const removePasskey = useMutation(api.security.removePasskey);
  const removeTotp = useMutation(api.security.removeTotp);
  const signOutEverywhere = useMutation(api.security.signOutEverywhere);
  const { signOut } = useAuthActions();
  const router = useRouter();
  const confirmed = useStepUp();

  const strong = async (question: string, fn: () => Promise<unknown>) => {
    if (!window.confirm(question)) return;
    try {
      await confirmed(fn, { strong: true });
    } catch (e) {
      alert(errText(e));
    }
  };

  return (
    <div style={{ maxWidth: 820 }}>
      <h1 className="font-fredoka" style={pageTitle}>Bezpieczeństwo</h1>
      <p style={pageDesc}>Sposoby logowania, zalogowane urządzenia i historia ważnych operacji.</p>

      {data === null && (
        <div style={{ ...card, maxWidth: 420 }}>
          <h2 style={h2}>Potwierdź, że to Ty</h2>
          <p style={sub}>Potem dodasz skan twarzy i kody zapasowe.</p>
          <SecondStepForm />
        </div>
      )}

      {data && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <section style={card}>
            <h2 style={h2}>Skan twarzy lub palca</h2>
            <p style={sub}>Najwygodniejszy sposób. Dodaj go na każdym telefonie, którego używasz.</p>
            {data.passkeys.map((p) => (
              <div key={p._id} style={row}>
                <div><strong>{p.name}</strong><div style={{ fontSize: 13, color: A.grey }}>{p.lastUsedAt ? `ostatnio ${when(p.lastUsedAt)}` : `dodano ${when(p.createdAt)}`}</div></div>
                <button style={btnDanger} onClick={() => strong(`Usunąć „${p.name}”?`, () => removePasskey({ id: p._id }))}>Usuń</button>
              </div>
            ))}
            <div style={{ marginTop: data.passkeys.length ? 12 : 0 }}><AddFaceButton /></div>
          </section>

          <section style={card}>
            <h2 style={h2}>Aplikacja z kodami</h2>
            <p style={sub}>Działa też bez internetu w telefonie. Dobry sposób zapasowy.</p>
            {data.totp
              ? <div style={row}><strong>Włączona</strong><button style={btnDanger} onClick={() => strong("Wyłączyć kody z aplikacji?", () => removeTotp({}))}>Wyłącz</button></div>
              : <AddApp />}
          </section>

          <section style={card}>
            <h2 style={h2}>Kody zapasowe</h2>
            <p style={{ ...sub, color: data.backupLeft < 3 ? "#b4232a" : A.grey }}>{data.backupLeft ? `Pozostało: ${data.backupLeft}. Nowe kody unieważnią stare.` : "Brak kodów. Bez nich możesz stracić dostęp po zgubieniu telefonu."}</p>
            <BackupCodes label={data.backupLeft ? "Wygeneruj nowe kody" : "Pokaż moje kody"} />
          </section>

          <section style={card}>
            <h2 style={h2}>Zalogowane urządzenia</h2>
            <p style={sub}>Sesja kończy się sama po 12 godzinach.</p>
            {data.sessions.map((s) => (
              <div key={s._id} style={row}>
                <div><strong>{s.device}</strong>{s.current && <span style={{ color: "#1f7a52", fontWeight: 700, fontSize: 13 }}> · to urządzenie</span>}<div style={{ fontSize: 13, color: A.grey }}>od {when(s.since)}</div></div>
              </div>
            ))}
            <button style={{ ...btnDanger, marginTop: 12 }} onClick={async () => {
              if (!window.confirm("Wylogować wszystkie urządzenia, także to?")) return;
              await signOutEverywhere({});
              await signOut();
              router.push("/login");
            }}>Wyloguj wszędzie</button>
          </section>

          {staff?.finance && staff.setUp && <AuditLog />}
        </div>
      )}
    </div>
  );
}

function AuditLog() {
  const { results, status, loadMore } = usePaginatedQuery(api.audit.list, {}, { initialNumItems: 20 });
  const [open, setOpen] = useState(false);
  return (
    <section style={card}>
      <h2 style={h2}>Rejestr operacji</h2>
      <p style={sub}>Kto i kiedy logował się, zmieniał zabezpieczenia lub pobierał dane. Wpisów nie można usunąć w panelu.</p>
      {results.slice(0, open ? undefined : 6).map((r) => (
        <div key={r._id} style={row}>
          <div style={{ minWidth: 0 }}>
            <strong style={{ color: r.result === "denied" ? "#b4232a" : undefined }}>{ACTION[r.action] ?? r.action}{r.result === "denied" ? " — odmowa" : ""}</strong>
            <div style={{ fontSize: 13, color: A.grey, overflowWrap: "anywhere" }}>{[r.actor === "CLI" ? "opiekun techniczny" : r.actor, r.target, details(r.details)].filter(Boolean).join(" · ")}</div>
          </div>
          <span style={{ fontSize: 13, color: A.grey }}>{when(r._creationTime)}</span>
        </div>
      ))}
      {!open && results.length > 6 && <button style={{ ...btnGhost, marginTop: 10 }} onClick={() => setOpen(true)}>Pokaż więcej</button>}
      {open && status === "CanLoadMore" && <button style={{ ...btnGhost, marginTop: 10 }} onClick={() => loadMore(30)}>Wczytaj starsze</button>}
    </section>
  );
}
