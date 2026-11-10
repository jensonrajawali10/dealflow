import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Cache Components (cacheComponents and partialPrefetching, on in the scaffold) are off on purpose (ruling R10a).
  // With them, every page sends a prerendered shell first, which fixes the status at 200 before a person or call
  // page can find out its record doesn't exist, so missing ones answer 200 instead of 404. Pages that read the
  // database call connection() and render on every request.
  // PGlite (the dev and e2e database) loads its WebAssembly files from node_modules, which breaks once bundled.
  // `next dev` would otherwise append its own managed block to AGENTS.md on every run (dev server and e2e).
  agentRules: false,
  serverExternalPackages: ["@electric-sql/pglite"],
};

export default nextConfig;
