import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ExceptionDesk",
  description: "Logistics exception handling: integration layer, rules engine, guard-railed AI agent and a human approval queue.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
