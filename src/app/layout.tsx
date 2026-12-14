import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "RelayGrid — San Antonio local delivery", template: "%s · RelayGrid" },
  description: "Reliable, fairly paid local delivery for San Antonio merchants. Pilot in progress.",
};
export const viewport: Viewport = { themeColor: "#101010", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-dvh bg-carbon text-cloud">{children}</body>
    </html>
  );
}
