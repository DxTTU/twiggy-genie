import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Twiggy Genie — order food by chatting",
  description:
    "Tell Genie what you feel like eating. It respects your diet, allergens and budget, previews the order, and only places it after you confirm.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-stone-50 text-stone-900 antialiased">{children}</body>
    </html>
  );
}
