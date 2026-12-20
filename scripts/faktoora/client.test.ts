import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  FaktooraApiError,
  FaktooraClient,
  PROD_API_URL,
  resolveApiUrl,
  resolveDownloadDestination,
} from "./client.ts";

describe("FaktooraClient", () => {
  let tmpRoot: string;

  beforeEach(() => {
    fs.mkdirSync("/tmp2", { recursive: true });
    tmpRoot = fs.mkdtempSync("/tmp2/faktoora-client-test-");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("defaults to prod URL and never reads .env.local unless --dev is set", () => {
    const fakeEnvLocal = path.join(tmpRoot, ".env.local");
    fs.writeFileSync(
      fakeEnvLocal,
      "VITE_CONVEX_URL=https://dev-example-123.convex.cloud\n",
    );

    expect(
      resolveApiUrl({ env: {}, envLocalPath: fakeEnvLocal }),
    ).toBe(PROD_API_URL);

    expect(
      resolveApiUrl({ dev: true, env: {}, envLocalPath: fakeEnvLocal }),
    ).toBe("https://dev-example-123.convex.site");

    expect(
      resolveApiUrl({
        dev: true,
        env: { FAKTOORA_API_URL: "https://override.convex.site/" },
        envLocalPath: fakeEnvLocal,
      }),
    ).toBe("https://override.convex.site");
  });

  test("downloadFile routes exclusively to /api/agent/file and enforces allowlist, symlink safety, and no-overwrite", async () => {
    const allowedDir = path.join(tmpRoot, "allowed");
    const outsideDir = path.join(tmpRoot, "outside");
    const slipboxDir = path.join(allowedDir, ".slipbox");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(slipboxDir, { recursive: true });

    const escapeLink = path.join(allowedDir, "escape");
    fs.symlinkSync(outsideDir, escapeLink);

    const slipboxLink = path.join(allowedDir, "sneaky");
    fs.symlinkSync(slipboxDir, slipboxLink);

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        expect(url).toBe(
        `${PROD_API_URL}/api/agent/file?monthKey=2026-03&storageId=_storage%3Ainv-1`,
      );
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer test-token",
      );
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });

    const client = new FaktooraClient({
      token: "test-token",
      fetchImpl: fetchMock as unknown as typeof fetch,
      allowedDownloadRoots: [allowedDir],
    });

    // Rejects direct .slipbox path before fetching
    await expect(
      client.downloadFile(
        "2026-03",
        "_storage:inv-1",
        path.join(slipboxDir, "invoice.pdf"),
      ),
    ).rejects.toThrow(/\.slipbox/);

    // Rejects symlink into .slipbox
    await expect(
      client.downloadFile(
        "2026-03",
        "_storage:inv-1",
        path.join(slipboxLink, "invoice.pdf"),
      ),
    ).rejects.toThrow(/\.slipbox/);

    // Rejects symlink escaping outside allowed root
    await expect(
      client.downloadFile(
        "2026-03",
        "_storage:inv-1",
        path.join(escapeLink, "mcp.json"),
      ),
    ).rejects.toThrow(/outside allowed roots/);

    // Rejects path outside allowed root
    await expect(
      client.downloadFile(
        "2026-03",
        "_storage:inv-1",
        path.join(outsideDir, "file.pdf"),
      ),
    ).rejects.toThrow(/outside allowed roots/);

    expect(fetchMock).not.toHaveBeenCalled();

    // Writes cleanly inside allowed root
    const target = path.join(allowedDir, "sub", "invoice.pdf");
    const result = await client.downloadFile("2026-03", "_storage:inv-1", target);
    expect(result.bytesWritten).toBe(4);
    expect(result.contentType).toBe("application/pdf");
    expect(fs.readFileSync(target)).toEqual(Buffer.from("%PDF"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Refuses overwrite by default
    await expect(
      client.downloadFile("2026-03", "_storage:inv-1", target),
    ).rejects.toThrow(/already exists/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("uploadInvoice streams raw file bytes in one request and surfaces 409 FaktooraApiError", async () => {
    const pdfPath = path.join(tmpRoot, "acme.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.7\nhello");
    const badPath = path.join(tmpRoot, "notes.txt");
    fs.writeFileSync(badPath, "hello");

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        expect(url).toBe(
        `${PROD_API_URL}/api/agent/invoices?monthKey=2026-03&fileName=acme.pdf`,
      );
      expect(init?.method).toBe("POST");
      return new Response(
        JSON.stringify({
          error: "Duplicate invoice already exists for this month",
          duplicateInvoiceId: "inv-1",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    });

    const client = new FaktooraClient({
      token: "test-token",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(client.uploadInvoice("2026-03", badPath)).rejects.toThrow(
      /Unsupported file extension/,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(
      client.uploadInvoice("2026-03", pdfPath),
    ).rejects.toMatchObject({
      name: "FaktooraApiError",
      status: 409,
    } satisfies Partial<FaktooraApiError>);
  });

  test("resolveDownloadDestination blocks writing directly to an allowed root directory itself", () => {
    expect(() => resolveDownloadDestination(tmpRoot, [tmpRoot])).toThrow(
      /already exists|outside allowed roots/,
    );
  });
});
