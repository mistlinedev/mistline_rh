import type { Metadata } from "next";
import { Fraunces, Geist, Geist_Mono } from "next/font/google";

import { Footer, Header } from "@/components/chrome";
import { network } from "@/lib/deployment";
import { CursorMist } from "@/components/cursor-mist";
import { Providers } from "@/components/providers";
import { Rail } from "@/components/rail";
import { SmoothScroll } from "@/components/smooth-scroll";

import "./globals.css";

const text = Geist({ subsets: ["latin"], variable: "--font-text", display: "swap" });
const code = Geist_Mono({ subsets: ["latin"], variable: "--font-code", display: "swap" });
// Fraunces with its SOFT axis turned up: the letter edges round off like shapes seen through mist.
const serif = Fraunces({ subsets: ["latin"], axes: ["SOFT", "WONK", "opsz"], style: ["normal", "italic"], variable: "--font-serif", display: "swap" });

// Link cards need absolute URLs. NEXT_PUBLIC_SITE_URL overrides the domain, for example for a preview.
const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://mistline.tech";
const title = "Mistline: private stop-loss for Robinhood Chain Stock Tokens";
const description =
  "Stop-loss, take-profit, trailing stop, bracket and buy orders whose prices stay encrypted until they fill. Executed by a NEAR-attested TEE agent and re-checked onchain.";
const card = { url: "/og.png", width: 1200, height: 630, alt: `Mistline. Your exits, in the mist. Live on ${network.chainName}.` };

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  verification: { google: "QmwARpGDIPk1NRTrsfeORv0479WlyOaSqOUief8wAqk" },
  title,
  description,
  openGraph: { type: "website", siteName: "Mistline", url: "/", title, description, images: [card] },
  twitter: { card: "summary_large_image", title, description, images: [card] },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: the head script adds the `js` class before React hydrates.
    <html lang="en" className={`${text.variable} ${code.variable} ${serif.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
      </head>
      <body className="min-h-screen">
        <Providers>
          <SmoothScroll />
          <Rail />
          <CursorMist />
          {/* From 1024 px the rail takes the left 84 px. Pages set their own width: the landing runs full bleed, the others use .shell. */}
          <div className="lg:pl-[84px]">
            <Header />
            <main>{children}</main>
            <Footer />
          </div>
        </Providers>
      </body>
    </html>
  );
}
