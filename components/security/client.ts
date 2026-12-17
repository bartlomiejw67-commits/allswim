"use client";

// Wspólne drobiazgi ekranów zabezpieczeń (przeglądarka).
import { startAuthentication, startRegistration, WebAuthnError } from "webauthn-browser";

export type Factor =
  | { method: "passkey"; response: unknown }
  | { method: "totp" | "email" | "backup"; code: string };
export type Result = { ok: true } | { ok: false; error: string };

// Czytelny komunikat z błędu Convex (tekst albo { code, message }).
export function errText(e: unknown, fallback = "Coś poszło nie tak. Spróbuj ponownie."): string {
  const d = (e as { data?: unknown })?.data;
  if (typeof d === "string") return d;
  if (d && typeof d === "object" && "message" in d) return String((d as { message: unknown }).message);
  return fallback;
}
export function isFreshRequired(e: unknown): boolean {
  const d = (e as { data?: unknown })?.data;
  return !!d && typeof d === "object" && (d as { code?: string }).code === "FRESH_REQUIRED";
}

// Losowy identyfikator tej przeglądarki — służy tylko do powiadomienia „logowanie z nowego urządzenia".
export function deviceInfo() {
  let deviceId = "";
  try {
    deviceId = localStorage.getItem("as-device") ?? "";
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      localStorage.setItem("as-device", deviceId);
    }
  } catch { /* tryb prywatny — każde logowanie będzie „nowe" */ }
  return { deviceId: deviceId || crypto.randomUUID(), device: deviceName() };
}
export function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Urządzenie";
  const br = /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "przeglądarka";
  return `${os}, ${br}`;
}

export const passkeySupported = () => typeof window !== "undefined" && !!window.PublicKeyCredential;

type Scan = { ok: true; response: unknown } | { ok: false; error: string };
function passkeyError(e: unknown): Scan {
  if (e instanceof WebAuthnError && e.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return { ok: false, error: "To urządzenie jest już dodane." };
  if ((e as Error)?.name === "NotAllowedError") return { ok: false, error: "Skan przerwany albo minął czas. Spróbuj jeszcze raz lub wybierz inny sposób." };
  return { ok: false, error: errText(e, "To urządzenie nie pozwala teraz na skan. Wybierz inny sposób.") };
}

type AuthOptions = Parameters<typeof startAuthentication>[0]["optionsJSON"];
type RegOptions = Parameters<typeof startRegistration>[0]["optionsJSON"];

export const isPhone = () => /iPhone|iPad|Android/.test(navigator.userAgent) || (/Mac OS/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

// Gdzie jest skan. "phone" = od razu kod QR do telefonu, "here" = urządzenie, na którym otwarto stronę.
// Bez tego przeglądarka na komputerze sama proponuje zapis w komputerze albo na koncie Google.
export type Place = "phone" | "here";

export async function scanFace(getOptions: () => Promise<unknown>, place: Place): Promise<Scan> {
  try {
    const options = (await getOptions()) as AuthOptions;
    const transport = place === "phone" ? "hybrid" : "internal";
    return {
      ok: true,
      response: await startAuthentication({
        optionsJSON: {
          ...options,
          hints: [place === "phone" ? "hybrid" : "client-device"],
          allowCredentials: options.allowCredentials?.map((c) => ({ ...c, transports: [transport] })),
        },
      }),
    };
  } catch (e) {
    return passkeyError(e);
  }
}
export async function enrollFace(options: unknown, place: Place): Promise<Scan> {
  try {
    const o = options as RegOptions;
    return {
      ok: true,
      response: await startRegistration({
        optionsJSON: {
          ...o,
          hints: [place === "phone" ? "hybrid" : "client-device"],
          authenticatorSelection: { ...o.authenticatorSelection, authenticatorAttachment: place === "phone" ? "cross-platform" : "platform" },
        },
      }),
    };
  } catch (e) {
    return passkeyError(e);
  }
}
