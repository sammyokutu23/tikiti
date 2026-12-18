import type { MetadataRoute } from "next";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

/** Private areas also require sign-in; this only saves crawlers the trip. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: ["/", "/organizer/apply"], disallow: ["/admin", "/organizer", "/account", "/api/", "/pay/", "/resale/mine"] },
    sitemap: `${env.appUrl}/sitemap.xml`,
  };
}
