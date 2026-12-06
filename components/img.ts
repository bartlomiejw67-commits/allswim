// Zdjęcia z Convex przez optymalizator Next.js (Vercel): zmniejszone do potrzebnej szerokości,
// w formacie WebP/AVIF, z cache. Oryginały potrafią mieć kilka MB (np. 3840×2160), a na stronie
// wyświetlają się jako kafelki kilkuset pikseli.

// Szerokości obsługiwane przez optymalizator (domyślne deviceSizes + imageSizes Next.js).
const WIDTHS = [256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840];
const snap = (w: number) => WIDTHS.find((x) => x >= w) ?? WIDTHS[WIDTHS.length - 1];

export function optUrl(url: string, width: number): string {
  if (!url || url.startsWith("/") || url.startsWith("data:")) return url; // pliki lokalne bez zmian
  return `/_next/image?url=${encodeURIComponent(url)}&w=${snap(width)}&q=75`;
}

// Atrybuty <img>: src + srcSet (1x i 2x dla ekranów o dużej gęstości) + sizes.
// `cssWidth` — przybliżona szerokość wyświetlania w pikselach CSS na komputerze,
// `sizes` — opcjonalnie dokładniejsza reguła dla telefonów.
export function optImg(url: string, cssWidth: number, sizes?: string) {
  if (!url || url.startsWith("/") || url.startsWith("data:")) return { src: url };
  const ws = [...new Set([snap(cssWidth), snap(cssWidth * 1.5), snap(cssWidth * 2)])];
  return {
    src: optUrl(url, cssWidth * 2),
    srcSet: ws.map((w) => `${optUrl(url, w)} ${w}w`).join(", "),
    sizes: sizes ?? `${cssWidth}px`,
  };
}
