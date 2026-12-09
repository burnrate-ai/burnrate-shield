import path from "node:path";
import type { NextConfig } from "next";

// The guard logic is NOT copied: the API imports ../price-guard.ts, ../jupiter.ts and ../shield.ts directly,
// so the web app runs exactly the code the tests and the MCP server run. Those files use Node ESM-style
// ".js" specifiers for ".ts" sources (tsx convention), so we build with webpack + extensionAlias.
// On Vercel set Root Directory = "web" (files outside it are included in the build by default).
const repoRoot = path.resolve(process.cwd(), "..");

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  agentRules: false,
  experimental: { agentUpgrade: false, externalDir: true },
  outputFileTracingRoot: repoRoot,
  webpack(config) {
    config.resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"], ...(config.resolve.extensionAlias ?? {}) };
    return config;
  },
};

export default nextConfig;
