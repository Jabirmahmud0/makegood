import type { NextConfig } from "next";

interface WebpackResolveConfig {
  extensionAlias?: Record<string, string[]>;
}

interface WebpackConfigLike {
  resolve?: WebpackResolveConfig;
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  transpilePackages: ["@makegood/core", "@makegood/db", "@makegood/simulator"],
  webpack: (config: WebpackConfigLike) => {
    // Workspace packages use TypeScript NodeNext `.js` import specifiers pointing at `.ts` source files.
    config.resolve ??= {};
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    };
    return config;
  },
};

export default nextConfig;
