import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";

export const metadata: Metadata = {
  title: "Burnrate Price Guard: check a Solana swap before your agent signs it",
  description:
    "Live Jupiter quote, CoinGecko onchain market data and Burnrate Shield policy decide ALLOW or BLOCK for an AI agent's Solana swap. Nothing is ever signed.",
  icons: { icon: "/flame.svg" },
};

export const viewport: Viewport = { themeColor: "#0d0b0a", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
