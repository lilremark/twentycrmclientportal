import "server-only";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { profileImages } from "@/lib/db/schema";

const profileImageReference =
  /^\/api\/profile-images\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const MAX_PROFILE_IMAGE_BYTES = 2_000_000;

function detectedImageType(bytes: Uint8Array) {
  const startsWith = (...signature: number[]) =>
    signature.every((byte, index) => bytes[index] === byte);

  if (startsWith(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (
    startsWith(0x52, 0x49, 0x46, 0x46) &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    startsWith(0x47, 0x49, 0x46, 0x38, 0x37, 0x61) ||
    startsWith(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)
  ) {
    return "image/gif";
  }
  return null;
}

export function isDatabaseProfileImageReference(
  value: string | null | undefined,
): value is string {
  return Boolean(value && profileImageReference.test(value));
}

export async function saveDatabaseProfileImage(
  userId: string,
  file: File | null | undefined,
) {
  if (!file || file.size === 0) return null;
  if (file.size > MAX_PROFILE_IMAGE_BYTES) {
    throw new Error("Profile images must be smaller than 2 MB.");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = detectedImageType(bytes);
  if (!contentType) {
    throw new Error("Upload a valid JPG, PNG, WEBP, or GIF image.");
  }

  const existing = await db.query.profileImages.findFirst({
    where: eq(profileImages.userId, userId),
  });
  const id = existing?.id ?? randomUUID();
  const now = new Date();
  await db
    .insert(profileImages)
    .values({
      id,
      userId,
      contentType,
      dataBase64: Buffer.from(bytes).toString("base64"),
      byteSize: bytes.byteLength,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: profileImages.userId,
      set: {
        contentType,
        dataBase64: Buffer.from(bytes).toString("base64"),
        byteSize: bytes.byteLength,
        updatedAt: now,
      },
    });

  return `/api/profile-images/${id}`;
}

export async function readDatabaseProfileImage(id: string) {
  const image = await db.query.profileImages.findFirst({
    where: eq(profileImages.id, id),
  });
  if (!image) return null;
  return {
    bytes: Buffer.from(image.dataBase64, "base64"),
    contentType: image.contentType,
    updatedAt: image.updatedAt,
  };
}

export async function deleteDatabaseProfileImage(userId: string) {
  await db.delete(profileImages).where(eq(profileImages.userId, userId));
}
