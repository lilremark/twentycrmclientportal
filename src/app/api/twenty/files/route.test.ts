import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({
  isAdministrator: vi.fn(),
  requirePortalViewContext: vi.fn(),
}));
const records = vi.hoisted(() => ({
  getScopedPortalRecord: vi.fn(),
  getTwentyRecord: vi.fn(),
}));

const view = {
  slug: "projects",
  isEnabled: true,
  validationErrors: [],
  objectNameSingular: "project",
  recordTitleField: null,
  columns: [{ name: "name" }],
  detailFields: [{ name: "contract" }],
  editFields: [],
  scopeMode: "records",
  scopeFieldName: null,
  allowedRecordIds: ["own-record"],
  fixedFilters: [],
};

vi.mock("@/lib/access", () => ({
  requireSession: vi.fn(async () => ({ user: { id: "viewer" } })),
  ...access,
}));
vi.mock("@/lib/integration-settings", () => ({
  getTwentyIntegrationSettings: vi.fn(async () => ({
    baseUrl: "https://crm.example.com",
    apiKey: "server-secret",
  })),
}));
vi.mock("@/lib/portal", () => ({
  getLatestMetadata: vi.fn(async () => []),
  getObjectMetadata: vi.fn(() => ({
    fields: [
      {
        name: "attachments",
        relationTargetObjectNameSingular: "attachment",
      },
    ],
  })),
  getPortalView: vi.fn(async () => view),
}));
vi.mock("@/lib/portal-record", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/portal-record")>()),
  getScopedPortalRecord: records.getScopedPortalRecord,
}));
vi.mock("@/lib/twenty/client", () => ({
  getTwentyRecord: records.getTwentyRecord,
}));

import { GET } from "@/app/api/twenty/files/route";

const ownRecord = {
  id: "own-record",
  contract: [{ fullPath: "/files/attachment/token/contract.png" }],
  attachments: {
    edges: [
      {
        node: {
          id: "attachment-1",
          fullPath: "https://crm.example.com/file/files-field/abc?token=t",
        },
      },
    ],
  },
};

const fetchMock = vi.fn();

function get(query: string, record = "own-record") {
  return GET(
    new Request(
      `https://portal.example.com/api/twenty/files?view=projects&record=${record}&${query}`,
    ),
  );
}

describe("Twenty file proxy", () => {
  beforeEach(() => {
    access.isAdministrator.mockResolvedValue(false);
    access.requirePortalViewContext.mockResolvedValue({
      view,
      twentyPersonId: null,
    });
    records.getScopedPortalRecord.mockImplementation(
      async ({ recordId }: { recordId: string }) =>
        recordId === ownRecord.id ? ownRecord : null,
    );
    records.getTwentyRecord.mockResolvedValue(ownRecord);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      new Response("file-body", { headers: { "content-type": "image/png" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("serves a file from a record in the viewer's scope", async () => {
    const response = await get("path=/files/attachment/token/contract.png");

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("file-body");
    const [target, init] = fetchMock.mock.calls[0]!;
    expect(String(target)).toBe(
      "https://crm.example.com/files/attachment/token/contract.png",
    );
    expect(init.headers.authorization).toBe("Bearer server-secret");
    expect(access.requirePortalViewContext).toHaveBeenCalledWith("projects");
    expect(records.getScopedPortalRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        recordId: "own-record",
        allowedRecordIds: ["own-record"],
      }),
    );
  });

  it("serves absolute attachment URLs from the record", async () => {
    const response = await get(
      `url=${encodeURIComponent("https://crm.example.com/file/files-field/abc?token=t")}`,
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("refuses a file path that is not on the record", async () => {
    const response = await get("path=/files/attachment/other/secret.pdf");

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses records outside the viewer's scope", async () => {
    const response = await get(
      "path=/files/attachment/token/contract.png",
      "foreign-record",
    );

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses disabled views for portal users", async () => {
    access.requirePortalViewContext.mockResolvedValue({
      view: { ...view, isEnabled: false },
      twentyPersonId: null,
    });

    const response = await get("path=/files/attachment/token/contract.png");

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets administrators open files from view previews", async () => {
    access.isAdministrator.mockResolvedValue(true);

    const response = await get("path=/files/attachment/token/contract.png");

    expect(response.status).toBe(200);
    expect(access.requirePortalViewContext).not.toHaveBeenCalled();
    expect(records.getTwentyRecord).toHaveBeenCalledWith(
      expect.objectContaining({ filter: { id: { eq: "own-record" } } }),
    );
  });

  it("requires the source view and record", async () => {
    const response = await GET(
      new Request(
        "https://portal.example.com/api/twenty/files?path=/files/attachment/token/contract.png",
      ),
    );

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "path=/rest/people",
    "path=/rest/metadata/objects",
    "path=/graphql",
    "path=/metadata",
    "path=/files/../rest/people",
    "path=/files/%2e%2e/rest/people",
    "path=/files/..%2Frest/people",
    "path=/files/..%5Crest/people",
    "path=/filesystem",
    `url=${encodeURIComponent("https://crm.example.com/rest/people")}`,
  ])("refuses non-file Twenty API paths (%s)", async (query) => {
    const response = await get(query);

    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses other origins", async () => {
    const response = await get(
      `url=${encodeURIComponent("https://evil.example.com/files/x.png")}`,
    );

    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
