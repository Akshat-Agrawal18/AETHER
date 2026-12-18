import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  typescript: {
    ignoreBuildErrors: false,
  },
  serverExternalPackages: [
    "@aether/runtime",
    "@aether/kernel",
    "@aether/orchestrator",
    "@aether/plugins",
    "better-sqlite3",
  ],
};

export default nextConfig;
