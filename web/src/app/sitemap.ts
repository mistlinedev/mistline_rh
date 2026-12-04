import type { MetadataRoute } from "next";

export const dynamic = "force-static";

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://mistline.tech";

export default function sitemap(): MetadataRoute.Sitemap {
  return ["/", "/app/", "/docs/", "/verify/", "/terms/", "/privacy/", "/token/"].map((path) => ({ url: new URL(path, siteUrl).toString() }));
}
