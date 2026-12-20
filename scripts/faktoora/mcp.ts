import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FaktooraApiError, FaktooraClient } from "./client.ts";

const monthKeySchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Month key must be YYYY-MM");

function toToolResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function toToolError(error: unknown) {
  const payload =
    error instanceof FaktooraApiError
      ? { error: error.message, status: error.status, details: error.body }
      : { error: error instanceof Error ? error.message : String(error) };
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function createFaktooraMcpServer(client: FaktooraClient): McpServer {
  const server = new McpServer({
    name: "faktoora",
    version: "1.0.0",
  });

  server.tool(
    "faktoora_get_month",
    "Read a month's Faktoora overview: invoices (with vatStatus), statements, merged transactions, unmatched expenses, statement coverage, and summary counts. Omits parsedText by default.",
    {
      monthKey: monthKeySchema,
      includeText: z
        .boolean()
        .optional()
        .describe("Include full parsedText fields (default false)"),
    },
    async ({ monthKey, includeText }) => {
      try {
        return toToolResult(
          await client.getMonth(monthKey, { includeText: Boolean(includeText) }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_get_unmatched",
    "List expenses in a month that still need an invoice (using Faktoora's exact transactionNeedsInvoice rule) together with statement coverage and summary counts.",
    {
      monthKey: monthKeySchema,
    },
    async ({ monthKey }) => {
      try {
        return toToolResult(await client.getUnmatched(monthKey));
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_get_invoice",
    "Read a single Faktoora invoice with its full analysis.parsedText and parsing.parsedText (no permanent file URLs returned).",
    {
      monthKey: monthKeySchema,
      invoiceId: z.string().min(1).optional(),
      storageId: z.string().min(1).optional(),
    },
    async ({ monthKey, invoiceId, storageId }) => {
      try {
        return toToolResult(
          await client.getInvoice(monthKey, { invoiceId, storageId }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_download_file",
    "Download one invoice or statement file via Faktoora's authenticated /api/agent/file endpoint into ~/lifespace/company/, ~/lifespace/personal/, or /tmp2/ (never .slipbox/; refuses overwrite by default).",
    {
      monthKey: monthKeySchema,
      storageId: z.string().min(1),
      destPath: z.string().min(1),
      overwrite: z.boolean().optional(),
    },
    async ({ monthKey, storageId, destPath, overwrite }) => {
      try {
        return toToolResult(
          await client.downloadFile(monthKey, storageId, destPath, {
            overwrite: Boolean(overwrite),
          }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_upload_invoice",
    "Upload a local invoice file (PDF/PNG/JPEG/WEBP, <=20 MiB) to Faktoora prod. Rejects duplicates with HTTP 409 before storing. Requires Stefan's explicit go before calling.",
    {
      monthKey: monthKeySchema,
      filePath: z.string().min(1),
      fileName: z.string().min(1).optional(),
    },
    async ({ monthKey, filePath, fileName }) => {
      try {
        return toToolResult(
          await client.uploadInvoice(monthKey, filePath, { fileName }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_upload_statement",
    "Upload a local bank statement (Revolut CSV or PDF, <=20 MiB) to Faktoora prod. Rejects invalid CSV/PDF or duplicates with HTTP 400/409 before storing. Requires Stefan's explicit go before calling.",
    {
      monthKey: monthKeySchema,
      filePath: z.string().min(1),
      fileType: z.enum(["pdf", "csv"]).optional(),
      fileName: z.string().min(1).optional(),
    },
    async ({ monthKey, filePath, fileType, fileName }) => {
      try {
        return toToolResult(
          await client.uploadStatement(monthKey, filePath, {
            fileType,
            fileName,
          }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_bind_transactions",
    "Bind transactions (including manual_transaction_<id>) to real invoice storageIds in a month. Returns 409 on conflicts unless force=true (which returns replacedBindings). Unbind and NOT_NEEDED are not exposed. Requires Stefan's explicit go before calling.",
    {
      monthKey: monthKeySchema,
      bindings: z
        .array(
          z.object({
            transactionId: z.string().min(1),
            invoiceStorageId: z.string().min(1),
          }),
        )
        .min(1),
      force: z.boolean().optional(),
    },
    async ({ monthKey, bindings, force }) => {
      try {
        return toToolResult(
          await client.bindTransactions(monthKey, bindings, {
            force: Boolean(force),
          }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  server.tool(
    "faktoora_rename_invoice",
    "Rename one invoice in a month. Requires Stefan's explicit go before calling.",
    {
      monthKey: monthKeySchema,
      storageId: z.string().min(1),
      invoiceId: z.string().min(1).optional(),
      name: z.string().min(1),
    },
    async ({ monthKey, storageId, invoiceId, name }) => {
      try {
        return toToolResult(
          await client.renameInvoice(monthKey, { storageId, invoiceId, name }),
        );
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  return server;
}

async function main() {
  const client = new FaktooraClient();
  const server = createFaktooraMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(encodeURI(process.argv[1].replace(/\\/g, "/")));

if (isDirectRun) {
  main().catch((error) => {
    process.stderr.write(
      `faktoora-mcp fatal: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
