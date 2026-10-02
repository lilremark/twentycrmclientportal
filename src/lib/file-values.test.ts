import { describe, expect, it } from "vitest";

import { extractPortalFiles, portalFileHref } from "@/lib/file-values";

describe("extractPortalFiles", () => {
  it("preserves the parent attachment ID for delete actions", () => {
    const files = extractPortalFiles({
      edges: [
        {
          node: {
            id: "attachment-1",
            name: "Contract",
            file: [
              {
                fullPath: "/files/contract.pdf",
                label: "contract.pdf",
                mimeType: "application/pdf",
              },
            ],
          },
        },
      ],
    });

    expect(files).toEqual([
      expect.objectContaining({
        attachmentId: "attachment-1",
        isPdf: true,
        label: "contract.pdf",
      }),
    ]);
  });

  it("does not expose a delete ID for a standalone file field", () => {
    const [file] = extractPortalFiles({
      id: "file-storage-id",
      fullPath: "/files/image.png",
      mimeType: "image/png",
    });

    expect(file?.attachmentId).toBeUndefined();
  });
});

describe("portalFileHref", () => {
  it("binds proxy links to the record the file was read from", () => {
    const source = { viewSlug: "projects", recordId: "record-1" };

    expect(portalFileHref("/files/a.pdf", source)).toBe(
      "/api/twenty/files?view=projects&record=record-1&path=%2Ffiles%2Fa.pdf",
    );
    expect(portalFileHref("https://crm.example.com/file/a", source, true)).toBe(
      "/api/twenty/files?view=projects&record=record-1&url=https%3A%2F%2Fcrm.example.com%2Ffile%2Fa&download=1",
    );
  });
});
