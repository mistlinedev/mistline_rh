import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Static export: the site is plain files on Cloudflare Pages. Every chain, NEAR and Supabase
// read happens in the browser, so there is no server to trust or to keep running.
const config: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ["@veilstop/shared"],
  turbopack: { root: fileURLToPath(new URL("..", import.meta.url)) },
};

export default config;
