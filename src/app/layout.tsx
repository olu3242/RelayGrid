import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Ziplogistics — San Antonio local delivery", template: "%s · Ziplogistics" },
  description: "Reliable, fairly paid local delivery for San Antonio merchants. Pilot in progress.",
};
export const viewport: Viewport = { themeColor: "#101010", width: "device-width", initialScale: 1 };

// B42: every page renders per request so its scripts carry that request's CSP nonce (a prerendered page would have none).
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection();
  return (
    <html lang="en">
      <body className="min-h-dvh bg-carbon text-cloud">{children}</body>
    </html>
  );
}
