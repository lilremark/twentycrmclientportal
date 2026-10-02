import { NextResponse } from "next/server";

import {
  isAdministrator,
  requirePortalViewContext,
  requireSession,
} from "@/lib/access";
import { extractPortalFiles } from "@/lib/file-values";
import { getTwentyIntegrationSettings } from "@/lib/integration-settings";
import {
  getLatestMetadata,
  getObjectMetadata,
  getPortalView,
} from "@/lib/portal";
import { getScopedPortalRecord, mergePortalFields } from "@/lib/portal-record";
import { getTwentyRecord } from "@/lib/twenty/client";

const safeInlineContentTypes = new Set([
  "application/pdf",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
]);

// Twenty serves stored files under these prefixes. Every other path on the
// Twenty origin is API surface (REST, GraphQL, metadata) and must never be
// reachable with the integration key on behalf of a portal user.
const twentyFilePathPrefixes = ["files/", "file/"];

function isTwentyFilePath(target: URL, base: URL) {
  const basePath = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;
  if (!target.pathname.startsWith(basePath)) return false;
  const relative = target.pathname.slice(basePath.length);
  // Reject encoded separators, dot segments and backslashes that the upstream
  // server could decode into a different route than the one checked here.
  if (/%2f|%5c|%2e|\\/i.test(relative)) return false;
  if (relative.split("/").some((segment) => segment === "." || segment === "..")) {
    return false;
  }
  return twentyFilePathPrefixes.some(
    (prefix) => relative.startsWith(prefix) && relative.length > prefix.length,
  );
}

function resolveFileTarget(raw: string, base: URL) {
  return /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, base);
}

// Loads the record a file link was rendered from, with the same view grant,
// record scope and field configuration the portal used to render it.
// Administrators preview any client, so their lookup is not client-scoped.
async function loadAuthorizedRecord(
  userId: string,
  viewSlug: string,
  recordId: string,
) {
  const admin = await isAdministrator(userId);
  const context = admin ? null : await requirePortalViewContext(viewSlug);
  const view = context ? context.view : await getPortalView(viewSlug);
  if (!view) return null;
  if (context && (!view.isEnabled || view.validationErrors.length > 0)) {
    return null;
  }
  const object = getObjectMetadata(
    await getLatestMetadata(),
    view.objectNameSingular,
  );
  if (!object) return null;
  const attachmentsField = object.fields.find(
    (field) =>
      field.name === "attachments" &&
      field.relationTargetObjectNameSingular === "attachment",
  );
  const fields = mergePortalFields(
    view.recordTitleField ? [{ name: view.recordTitleField }] : [],
    view.columns,
    view.detailFields,
    view.editFields,
    attachmentsField ? [{ name: attachmentsField.name }] : [],
  );
  if (!context) {
    return getTwentyRecord({
      objectNameSingular: view.objectNameSingular,
      fields,
      metadataFields: object.fields,
      filter: { id: { eq: recordId } },
    });
  }
  return getScopedPortalRecord({
    objectNameSingular: view.objectNameSingular,
    fields,
    metadataFields: object.fields,
    recordId,
    scopeMode: view.scopeMode,
    scopeFieldName: view.scopeFieldName,
    allowedRecordIds: view.allowedRecordIds,
    twentyPersonId: context.twentyPersonId,
    fixedFilters: view.fixedFilters,
  });
}

function contentDisposition(filename: string | null, download: boolean) {
  const safe = filename?.replace(/["\r\n]/g, "") || "twenty-file";
  return `${download ? "attachment" : "inline"}; filename="${safe}"`;
}

export async function GET(request: Request) {
  const session = await requireSession();
  const settings = await getTwentyIntegrationSettings();
  const requestUrl = new URL(request.url);
  const viewSlug = requestUrl.searchParams.get("view");
  const recordId = requestUrl.searchParams.get("record");
  const rawUrl = requestUrl.searchParams.get("url");
  const rawPath = requestUrl.searchParams.get("path");
  const download = requestUrl.searchParams.get("download") === "1";
  if (!rawUrl && !rawPath) {
    return NextResponse.json({ error: "Missing file path" }, { status: 400 });
  }
  if (!viewSlug || !recordId) {
    return NextResponse.json({ error: "Missing file record" }, { status: 400 });
  }

  const base = new URL(settings.baseUrl);
  let target: URL;
  try {
    target = rawUrl ? new URL(rawUrl) : new URL(rawPath ?? "", base);
  } catch {
    return NextResponse.json({ error: "Invalid file URL" }, { status: 400 });
  }
  if (!["http:", "https:"].includes(target.protocol)) {
    return NextResponse.json(
      { error: "File protocol is not allowed" },
      { status: 403 },
    );
  }
  if (target.origin !== base.origin) {
    return NextResponse.json({ error: "File origin is not allowed" }, { status: 403 });
  }
  if (target.username || target.password || !isTwentyFilePath(target, base)) {
    return NextResponse.json({ error: "File path is not allowed" }, { status: 403 });
  }

  const record = await loadAuthorizedRecord(session.user.id, viewSlug, recordId);
  const recordFileUrls = new Set(
    extractPortalFiles(record ? Object.values(record) : []).flatMap((file) => {
      try {
        return [resolveFileTarget(file.path, base).href];
      } catch {
        return [];
      }
    }),
  );
  if (!recordFileUrls.has(target.href)) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }

  const response = await fetch(target, {
    headers: { authorization: `Bearer ${settings.apiKey}` },
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    return NextResponse.json(
      { error: "File could not be loaded" },
      { status: response.status },
    );
  }

  const contentType = (
    response.headers.get("content-type") ?? "application/octet-stream"
  )
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  const forceDownload = download || !safeInlineContentTypes.has(contentType);
  const filename = target.pathname.split("/").filter(Boolean).at(-1) ?? null;
  return new Response(response.body, {
    headers: {
      "cache-control": "private, no-store",
      "content-disposition": contentDisposition(filename, forceDownload),
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": contentType,
      "x-content-type-options": "nosniff",
    },
  });
}
