import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { connection } from "next/server";
import "./globals.css";

// Served from here, so no visitor's address goes to a font company. Both are under the SIL Open Font License (src/app/fonts).
const body = localFont({ src: "./fonts/inter.woff2", weight: "100 900", variable: "--font-inter", display: "swap" });
const display = localFont({ src: "./fonts/space-grotesk.woff2", weight: "300 700", variable: "--font-grotesk", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Ziplogistics — San Antonio local delivery", template: "%s · Ziplogistics" },
  description: "Reliable, fairly paid local delivery for San Antonio merchants. Pilot in progress.",
};
export const viewport: Viewport = { themeColor: "#101010", width: "device-width", initialScale: 1 };

// B42: every page renders per request so its scripts carry that request's CSP nonce (a prerendered page would have none).
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection();
  return (
    <html lang="en" className={`${body.variable} ${display.variable}`}>
      <body className="min-h-dvh bg-carbon text-cloud">{children}</body>
    </html>
  );
}
