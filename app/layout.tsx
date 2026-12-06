import type { Metadata } from "next";
import { Baloo_2, Nunito } from "next/font/google";
import { ConvexClientProvider } from "@/components/ConvexClientProvider";
import SiteAnalytics from "@/components/SiteAnalytics";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://allswim.pl"),
  title: "Nauka pływania dla dzieci w Tczewie – ALL SWIM",
  description:
    "ALL SWIM – szkółka pływacka w Tczewie. Nauka pływania dla dzieci: małe grupy, cierpliwe i bezpieczne podejście, doświadczona instruktorka. Zapisz dziecko na zajęcia.",
  keywords: [
    "nauka pływania Tczew",
    "nauka pływania dla dzieci Tczew",
    "szkółka pływacka Tczew",
    "lekcje pływania Tczew",
    "pływanie dzieci Tczew",
    "instruktor pływania Tczew",
    "ALL SWIM",
  ],
  applicationName: "ALL SWIM",
  authors: [{ name: "ALL SWIM" }],
  alternates: { canonical: "/" },
  verification: { google: "Emll6q9p9jHrpOc-ZJPqHfXt90a7h2h3kp40SqIc2bo" },
  icons: { icon: "/logo.png", apple: "/logo.png" },
  robots: {
    index: true,
    follow: true,
    googleBot: { index: true, follow: true, "max-image-preview": "large" },
  },
  openGraph: {
    title: "Nauka pływania dla dzieci w Tczewie – ALL SWIM",
    description:
      "Szkółka pływacka ALL SWIM w Tczewie. Cierpliwa, bezpieczna nauka pływania dla dzieci w małych grupach.",
    url: "/",
    siteName: "ALL SWIM",
    images: [{ url: "/logo.png", width: 480, height: 368, alt: "ALL SWIM – nauka pływania Tczew" }],
    locale: "pl_PL",
    type: "website",
  },
  twitter: {
    card: "summary",
    title: "Nauka pływania dla dzieci w Tczewie – ALL SWIM",
    description: "Szkółka pływacka ALL SWIM · nauka pływania dla dzieci · Tczew",
    images: ["/logo.png"],
  },
};

// Dane strukturalne (dla Google) — lokalna działalność w Tczewie.
const jsonLd = {
  "@context": "https://schema.org",
  "@type": "SportsActivityLocation",
  name: "ALL SWIM",
  description: "Szkółka pływacka – nauka pływania dla dzieci w Tczewie.",
  url: "https://allswim.pl",
  logo: "https://allswim.pl/logo.png",
  image: "https://allswim.pl/logo.png",
  telephone: "+48 601 180 250",
  email: "allswimkontakt@gmail.com",
  areaServed: { "@type": "City", name: "Tczew" },
  address: {
    "@type": "PostalAddress",
    addressLocality: "Tczew",
    addressRegion: "pomorskie",
    addressCountry: "PL",
  },
  sport: "Swimming",
};

// Czcionki z naszego serwera (next/font) — bez czekania na Google Fonts przy wczytywaniu strony.
const baloo = Baloo_2({ subsets: ["latin", "latin-ext"], weight: ["500", "600", "700", "800"], variable: "--nf-baloo", display: "swap" });
const nunito = Nunito({ subsets: ["latin", "latin-ext"], weight: ["400", "600", "700", "800"], variable: "--nf-nunito", display: "swap" });

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="pl" className={`${baloo.variable} ${nunito.variable}`}>
      <head>
        {/* Wcześniejsze połączenie z bazą (dane strony przychodzą przez websocket Convex). */}
        {process.env.NEXT_PUBLIC_CONVEX_URL && <link rel="preconnect" href={process.env.NEXT_PUBLIC_CONVEX_URL} />}
      </head>
      <body>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
        <ConvexClientProvider>{children}</ConvexClientProvider>
        <SiteAnalytics />
      </body>
    </html>
  );
}
