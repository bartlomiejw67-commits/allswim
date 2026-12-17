"use client";

import { createContext, ReactNode, useCallback, useContext, useRef, useState } from "react";
import { useAction, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { A, btnGhost } from "@/components/admin/ui";
import { FactorPicker } from "./FactorPicker";
import { deviceInfo, isFreshRequired } from "./client";

// Drugi krok dla zalogowanej osoby. allowEmail=false przy zmianie zabezpieczeń.
export function SecondStepForm({ allowEmail = true, onDone }: { allowEmail?: boolean; onDone?: () => void }) {
  const status = useQuery(api.security.status);
  const passkeyOptions = useAction(api.securityNode.passkeyOptions);
  const verify = useAction(api.securityNode.verify);
  const sendEmailCode = useAction(api.securityNode.sendEmailCode);
  if (!status?.staff) return null;
  return (
    <FactorPicker
      methods={status.staff.methods}
      maskedEmail={status.staff.maskedEmail}
      passkeyOptions={() => passkeyOptions({})}
      sendEmail={allowEmail ? () => sendEmailCode({ purpose: "second", deviceId: deviceInfo().deviceId }) : undefined}
      submit={async (factor) => {
        const r = await verify({ factor, ...deviceInfo() });
        if (r.ok) onDone?.();
        return r;
      }}
    />
  );
}

type Run = <R>(fn: () => Promise<R>, opts?: { strong?: boolean }) => Promise<R | undefined>;
const StepUpContext = createContext<Run | null>(null);

// const confirmed = useStepUp();
// await confirmed(() => mutacja({...}));  → gdy serwer wymaga świeżego potwierdzenia, pokaże okienko i powtórzy operację.
// Zwraca undefined, gdy ktoś zamknie okienko. Pozostałe błędy są rzucane dalej.
export function useStepUp(): Run {
  const run = useContext(StepUpContext);
  if (!run) throw new Error("useStepUp działa tylko w panelu administratora.");
  return run;
}

export function StepUpProvider({ children }: { children: ReactNode }) {
  const staff = useQuery(api.security.status)?.staff;
  const [open, setOpen] = useState<{ strong: boolean } | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const ask = useCallback((strong: boolean) => new Promise<boolean>((resolve) => {
    resolver.current?.(false);
    resolver.current = resolve;
    setOpen({ strong });
  }), []);
  const close = (ok: boolean) => { setOpen(null); resolver.current?.(ok); resolver.current = null; };

  const run: Run = async (fn, opts) => {
    const strong = !!opts?.strong && !!staff?.setUp;
    if (strong && !(staff!.strong && staff!.fresh) && !(await ask(true))) return undefined;
    try {
      return await fn();
    } catch (e) {
      if (!isFreshRequired(e)) throw e;
      if (!(await ask(strong))) return undefined;
      return await fn();
    }
  };

  return (
    <StepUpContext.Provider value={run}>
      {children}
      {open && (
        <div role="dialog" aria-modal="true" aria-labelledby="stepup-title" onKeyDown={(e) => { if (e.key === "Escape") close(false); }}
          style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(8,30,50,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ width: "min(420px,100%)", maxHeight: "90vh", overflowY: "auto", background: "#fff", borderRadius: 20, boxShadow: "0 30px 80px rgba(0,0,0,0.3)", padding: 26, textAlign: "center" }}>
            <h2 id="stepup-title" className="font-fredoka" style={{ fontSize: 21, color: A.navyDeep, margin: "0 0 6px" }}>Potwierdź, że to Ty</h2>
            <p style={{ fontSize: 14, color: A.grey, margin: "0 0 18px", lineHeight: 1.5 }}>Ta operacja dotyczy wrażliwych danych. Potwierdzenie działa przez 10 minut.</p>
            <SecondStepForm allowEmail={!open.strong} onDone={() => close(true)} />
            <button type="button" style={{ ...btnGhost, marginTop: 14 }} onClick={() => close(false)}>Anuluj</button>
          </div>
        </div>
      )}
    </StepUpContext.Provider>
  );
}
