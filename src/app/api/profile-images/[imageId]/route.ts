import { notFound } from "next/navigation";

import { getCurrentSession } from "@/lib/access";
import { readDatabaseProfileImage } from "@/lib/profile-images";

export async function GET(
  _request: Request,
  context: { params: Promise<{ imageId: string }> },
) {
  if (!(await getCurrentSession())) notFound();

  const { imageId } = await context.params;
  const image = await readDatabaseProfileImage(imageId);
  if (!image) notFound();

  return new Response(image.bytes, {
    headers: {
      "cache-control": "private, no-cache, no-store, max-age=0",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": image.contentType,
      "last-modified": image.updatedAt.toUTCString(),
      "x-content-type-options": "nosniff",
    },
  });
}
