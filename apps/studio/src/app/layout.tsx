import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AETHER // RUNTIME",
  description:
    "AETHER developer studio — a provenance-grounded console for the autonomous agent runtime.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="antialiased bg-background text-foreground">{children}</body>
    </html>
  );
}
