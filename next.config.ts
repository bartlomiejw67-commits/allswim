import type { NextConfig } from "next";

// Nagłówki bezpieczeństwa. connect-src ogranicza, dokąd strona może wysłać dane (utrudnia wykradzenie sesji),
// frame-ancestors blokuje osadzenie panelu na obcej stronie.
const dev = process.env.NODE_ENV === "development";
const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL ?? "";
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval' https://va.vercel-scripts.com" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.convex.cloud",
  "media-src 'self' blob: https://*.convex.cloud",
  "font-src 'self' data:",
  `connect-src 'self' ${convexUrl} ${convexUrl.replace(/^http/, "ws")}${dev ? " ws://localhost:*" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

const nextConfig: NextConfig = {
  headers: async () => [{ source: "/(.*)", headers: securityHeaders }],
  // Bez kółka „N" w rogu podglądu lokalnego (wskaźnik trybu deweloperskiego) — mylił przy oglądaniu strony.
  devIndicators: false,
  // Convex storage serves images from this host (galeria, obozy itp.).
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "*.convex.cloud" },
    ],
    // Zdjęcia w storage mają stałe adresy (nowe zdjęcie = nowy adres), więc można je długo trzymać w cache.
    minimumCacheTTL: 2678400,
  },
};

export default nextConfig;
