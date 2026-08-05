import "server-only";

import { and, eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { portalDashboardLayouts } from "@/lib/db/schema";

export async function getPortalDashboardLayouts(
  userId: string,
  portalViewId: string,
) {
  const saved = await db.query.portalDashboardLayouts.findFirst({
    where: and(
      eq(portalDashboardLayouts.userId, userId),
      eq(portalDashboardLayouts.portalViewId, portalViewId),
    ),
  });
  return saved?.layouts ?? {};
}
