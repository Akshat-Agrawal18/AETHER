import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // AETHER_STANDALONE=1 builds the self-contained server that the installers ship.
  ...(process.env.AETHER_STANDALONE ? { output: "standalone" as const, outputFileTracingRoot: path.join(__dirname, "../..") } : {}),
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
