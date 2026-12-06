import type { NextConfig } from "next";

const nextConfig: NextConfig = {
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
