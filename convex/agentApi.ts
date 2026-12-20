import { v } from "convex/values";
import type { HttpRouter } from "convex/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import {
  httpAction,
  internalMutation,
  internalQuery,
} from "./_generated/server";
import {
  applyTransactionInvoiceBindingsCore,
  insertIncomingInvoiceCore,
  insertStatementCore,
  updateInvoiceNameCore,
} from "./invoices";
import { detectStrictFileType } from "./lib/fileType";
import { transactionNeedsInvoice } from "./lib/transactionNeedsInvoice";
import {
  parseCsvTransactions,
  statementTransactionValidator,
} from "./monthData";
import {
  getInvoiceVatStatus,
  getMergedTransactionsFromNormalized,
  listNormalizedBindings,
  listNormalizedInvoices,
  listNormalizedStatements,
} from "./normalizedMonthStore";

export const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function parseMonthKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return MONTH_KEY_RE.test(trimmed) ? trimmed : null;
}

function sanitizeFileName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 255 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    return null;
  }
  return trimmed;
}

export async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function constantTimeTokenEquals(
  provided: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(aHash);
  const b = new Uint8Array(bHash);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function hasInvoiceAnalysisError(invoice: Doc<"incomingInvoices">): boolean {
  const { analysis } = invoice;
  return (
    analysis.analysisBigError !== null ||
    analysis.date.error !== null ||
    analysis.sender.error !== null ||
    analysis.amount.error !== null ||
    analysis.parsedText.error !== null
  );
}

function isInvoiceAnalysisPending(invoice: Doc<"incomingInvoices">): boolean {
  if (hasInvoiceAnalysisError(invoice)) {
    return false;
  }
  const { analysis } = invoice;
  return (
    analysis.date.lastUpdated === null &&
    analysis.sender.lastUpdated === null &&
    analysis.amount.lastUpdated === null &&
    analysis.parsedText.lastUpdated === null
  );
}

function projectInvoiceForAgent(
  invoice: Doc<"incomingInvoices">,
  userVatId: string | undefined,
  includeText: boolean,
) {
  const vatStatus = getInvoiceVatStatus(invoice, userVatId);
  const analysis = includeText
    ? invoice.analysis
    : {
        ...invoice.analysis,
        parsedText: {
          value: null,
          omitted: Boolean(invoice.analysis.parsedText.value),
          error: invoice.analysis.parsedText.error,
          lastUpdated: invoice.analysis.parsedText.lastUpdated,
        },
      };
  const parsing = includeText
    ? invoice.parsing
    : {
        parsedText: {
          value: null,
          omitted: Boolean(invoice.parsing.parsedText.value),
          error: invoice.parsing.parsedText.error,
          lastUpdated: invoice.parsing.parsedText.lastUpdated,
        },
      };

  return {
    _id: invoice._id,
    monthKey: invoice.monthKey,
    invoiceId: invoice.invoiceId,
    storageId: invoice.storageId,
    fileName: invoice.fileName,
    name: invoice.name,
    fileHash: invoice.fileHash,
    isDuplicate: Boolean(invoice.isDuplicate),
    duplicateOfStorageId: invoice.duplicateOfStorageId,
    uploadedAt: invoice.uploadedAt,
    vatStatus,
    analysis,
    parsing,
  };
}

function projectStatementForAgent(statement: Doc<"statements">) {
  return {
    _id: statement._id,
    monthKey: statement.monthKey,
    statementId: statement.statementId,
    storageId: statement.storageId,
    fileName: statement.fileName,
    fileType: statement.fileType,
    fileHash: statement.fileHash,
    isDuplicate: Boolean(statement.isDuplicate),
    duplicateOfStorageId: statement.duplicateOfStorageId,
    uploadedAt: statement.uploadedAt,
  };
}

function contentDispositionFileName(fileName: string): string {
  const safeAscii = fileName.replace(/[^A-Za-z0-9._-]/g, "_");
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

async function authenticateAgentRequest(
  ctx: ActionCtx,
  request: Request,
): Promise<
  { ok: true; userId: Id<"users"> } | { ok: false; response: Response }
> {
  const expectedToken = process.env.AGENT_API_TOKEN?.trim();
  const rawUserId = process.env.AGENT_API_USER_ID?.trim();
  if (!expectedToken || !rawUserId) {
    return {
      ok: false,
      response: jsonResponse({ error: "Agent API is not configured" }, 503),
    };
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return {
      ok: false,
      response: jsonResponse({ error: "Unauthorized" }, 401),
    };
  }

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const providedToken = match?.[1]?.trim();
  if (
    !providedToken ||
    !(await constantTimeTokenEquals(providedToken, expectedToken))
  ) {
    return {
      ok: false,
      response: jsonResponse({ error: "Unauthorized" }, 401),
    };
  }

  const userId = await ctx.runQuery(internal.agentApi.resolvePinnedUser, {
    rawUserId,
  });
  if (!userId) {
    return {
      ok: false,
      response: jsonResponse(
        { error: "Agent API user is misconfigured" },
        503,
      ),
    };
  }

  return { ok: true, userId };
}

export const resolvePinnedUser = internalQuery({
  args: {
    rawUserId: v.string(),
  },
  handler: async (ctx, args): Promise<Id<"users"> | null> => {
    const userId = ctx.db.normalizeId("users", args.rawUserId);
    if (!userId) {
      return null;
    }

    const user = await ctx.db.get(userId);
    if (!user || user.isAnonymous) {
      return null;
    }

    return userId;
  },
});

export const getMonthOverviewInternal = internalQuery({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    includeText: v.boolean(),
  },
  handler: async (ctx, args) => {
    const [userSettings, invoices, statements, bindings, mergedTransactions] =
      await Promise.all([
        ctx.db
          .query("userSettings")
          .withIndex("by_user", (q) => q.eq("userId", args.userId))
          .first(),
        listNormalizedInvoices(ctx, args.userId, args.monthKey),
        listNormalizedStatements(ctx, args.userId, args.monthKey),
        listNormalizedBindings(ctx, args.userId, args.monthKey),
        getMergedTransactionsFromNormalized(ctx, args.userId, args.monthKey),
      ]);

    const userVatId = userSettings?.vatId;
    const projectedInvoices = invoices.map((invoice) =>
      projectInvoiceForAgent(invoice, userVatId, args.includeText),
    );
    const projectedStatements = statements.map(projectStatementForAgent);

    const unmatchedTransactions = mergedTransactions.filter(
      (transaction) =>
        transactionNeedsInvoice(transaction) &&
        !transaction.boundInvoiceStorageId,
    );

    const statementTransactions = mergedTransactions.filter(
      (transaction) => transaction.type !== "MANUAL",
    );
    const statementDates = statementTransactions
      .map((t) => (t.dateCompleted || t.dateStarted).trim())
      .filter((d) => d.length > 0)
      .sort();

    let missingVatCount = 0;
    let duplicateCount = 0;
    let analysisErrorCount = 0;
    let pendingAnalysisCount = 0;

    for (let i = 0; i < invoices.length; i++) {
      const invoice = invoices[i];
      const projected = projectedInvoices[i];
      if (invoice.isDuplicate) {
        duplicateCount++;
        continue;
      }
      if (projected.vatStatus === "missing") {
        missingVatCount++;
      }
      if (hasInvoiceAnalysisError(invoice)) {
        analysisErrorCount++;
      } else if (isInvoiceAnalysisPending(invoice)) {
        pendingAnalysisCount++;
      }
    }

    return {
      monthKey: args.monthKey,
      incomingInvoices: projectedInvoices,
      statements: projectedStatements,
      transactionInvoiceBindings: bindings,
      mergedTransactions,
      unmatchedTransactions,
      statementCoverage: {
        statementCount: statements.length,
        csvStatementCount: statements.filter((s) => s.fileType === "csv")
          .length,
        pdfStatementCount: statements.filter((s) => s.fileType === "pdf")
          .length,
        transactionCount: statementTransactions.length,
        earliestDate: statementDates[0] ?? null,
        latestDate: statementDates[statementDates.length - 1] ?? null,
      },
      summary: {
        invoiceCount: invoices.length,
        uniqueInvoiceCount: invoices.length - duplicateCount,
        statementCount: statements.length,
        transactionCount: mergedTransactions.length,
        unmatchedExpenseCount: unmatchedTransactions.length,
        missingVatCount,
        duplicateCount,
        analysisErrorCount,
        pendingAnalysisCount,
      },
    };
  },
});

export const getInvoiceInternal = internalQuery({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    invoiceId: v.optional(v.string()),
    rawStorageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const normalizedStorageId = args.rawStorageId
      ? ctx.db.system.normalizeId("_storage", args.rawStorageId)
      : null;
    if (args.rawStorageId && !normalizedStorageId) {
      return null;
    }

    let invoice: Doc<"incomingInvoices"> | null = null;

    if (args.invoiceId) {
      const invoiceId = args.invoiceId;
      invoice = await ctx.db
        .query("incomingInvoices")
        .withIndex("by_user_month_and_invoice_id", (q) =>
          q
            .eq("userId", args.userId)
            .eq("monthKey", args.monthKey)
            .eq("invoiceId", invoiceId),
        )
        .unique();

      if (
        invoice &&
        normalizedStorageId &&
        invoice.storageId !== normalizedStorageId
      ) {
        return null;
      }
    } else if (normalizedStorageId) {
      const candidates = await ctx.db
        .query("incomingInvoices")
        .withIndex("by_user_month_and_storage_id", (q) =>
          q
            .eq("userId", args.userId)
            .eq("monthKey", args.monthKey)
            .eq("storageId", normalizedStorageId),
        )
        .collect();
      invoice =
        candidates.sort((a, b) => b.uploadedAt - a.uploadedAt)[0] ?? null;
    }

    if (!invoice) {
      return null;
    }

    const userSettings = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();

    return projectInvoiceForAgent(invoice, userSettings?.vatId, true);
  },
});

export const checkFileOwnershipInternal = internalQuery({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    rawStorageId: v.string(),
  },
  handler: async (ctx, args) => {
    const storageId = ctx.db.system.normalizeId("_storage", args.rawStorageId);
    if (!storageId) {
      return null;
    }

    const invoice = await ctx.db
      .query("incomingInvoices")
      .withIndex("by_user_month_and_storage_id", (q) =>
        q
          .eq("userId", args.userId)
          .eq("monthKey", args.monthKey)
          .eq("storageId", storageId),
      )
      .first();

    if (invoice) {
      return {
        storageId,
        fileName: invoice.fileName,
        kind: "invoice" as const,
      };
    }

    const statement = await ctx.db
      .query("statements")
      .withIndex("by_user_month_and_storage_id", (q) =>
        q
          .eq("userId", args.userId)
          .eq("monthKey", args.monthKey)
          .eq("storageId", storageId),
      )
      .first();

    if (statement) {
      return {
        storageId,
        fileName: statement.fileName,
        kind: "statement" as const,
        fileType: statement.fileType,
      };
    }

    return null;
  },
});

export const findDuplicateInvoiceInternal = internalQuery({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    fileHash: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("incomingInvoices")
      .withIndex("by_user_and_month", (q) =>
        q.eq("userId", args.userId).eq("monthKey", args.monthKey),
      )
      .collect();

    const duplicate = existing.find(
      (invoice) => invoice.fileHash && invoice.fileHash === args.fileHash,
    );
    if (!duplicate) {
      return null;
    }
    return {
      duplicateInvoiceId: duplicate.invoiceId,
      duplicateStorageId: duplicate.storageId,
    };
  },
});

export const findDuplicateStatementInternal = internalQuery({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    fileHash: v.string(),
  },
  handler: async (ctx, args) => {
    const duplicate = await ctx.db
      .query("statements")
      .withIndex("by_user_month_and_file_hash", (q) =>
        q
          .eq("userId", args.userId)
          .eq("monthKey", args.monthKey)
          .eq("fileHash", args.fileHash),
      )
      .first();

    if (!duplicate) {
      return null;
    }
    return {
      duplicateStatementId: duplicate.statementId,
      duplicateStorageId: duplicate.storageId,
    };
  },
});

export const registerInvoiceForAgent = internalMutation({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    storageId: v.id("_storage"),
    fileName: v.string(),
    fileHash: v.string(),
  },
  handler: async (ctx, args) => {
    return await insertIncomingInvoiceCore(ctx, args.userId, {
      monthKey: args.monthKey,
      storageId: args.storageId,
      fileName: args.fileName,
      fileHash: args.fileHash,
      rejectDuplicate: true,
    });
  },
});

export const registerStatementForAgent = internalMutation({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    storageId: v.id("_storage"),
    fileName: v.string(),
    fileType: v.union(v.literal("pdf"), v.literal("csv")),
    parsedTransactions: v.array(statementTransactionValidator),
    fileHash: v.string(),
  },
  handler: async (ctx, args) => {
    return await insertStatementCore(ctx, args.userId, {
      monthKey: args.monthKey,
      storageId: args.storageId,
      fileName: args.fileName,
      fileType: args.fileType,
      parsedTransactions: args.parsedTransactions,
      fileHash: args.fileHash,
      rejectDuplicate: true,
    });
  },
});

export const bindTransactionsForAgent = internalMutation({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    bindings: v.array(
      v.object({
        transactionId: v.string(),
        invoiceStorageId: v.string(),
      }),
    ),
    force: v.boolean(),
  },
  handler: async (ctx, args) => {
    if (args.bindings.length === 0) {
      return {
        status: "invalid" as const,
        error: "bindings must be a non-empty array",
      };
    }

    const seenTransactions = new Set<string>();
    const seenInvoices = new Set<string>();
    const normalizedBindings: Array<{
      transactionId: string;
      invoiceStorageId: Id<"_storage">;
    }> = [];

    for (const pair of args.bindings) {
      const transactionId = pair.transactionId.trim();
      const rawInvoiceId = pair.invoiceStorageId.trim();
      if (!transactionId) {
        return {
          status: "invalid" as const,
          error: "transactionId must be non-empty",
        };
      }
      if (!rawInvoiceId || rawInvoiceId === "NOT_NEEDED") {
        return {
          status: "invalid" as const,
          error:
            "invoiceStorageId must be a real invoice storageId (unbind and NOT_NEEDED are not allowed)",
        };
      }
      const invoiceStorageId = ctx.db.system.normalizeId("_storage", rawInvoiceId);
      if (!invoiceStorageId) {
        return {
          status: "invalid" as const,
          error: `Invalid invoiceStorageId: ${rawInvoiceId}`,
        };
      }
      if (seenTransactions.has(transactionId)) {
        return {
          status: "invalid" as const,
          error: `Duplicate transactionId in request: ${transactionId}`,
        };
      }
      if (seenInvoices.has(invoiceStorageId)) {
        return {
          status: "invalid" as const,
          error: `Duplicate invoiceStorageId in request: ${invoiceStorageId}`,
        };
      }
      seenTransactions.add(transactionId);
      seenInvoices.add(invoiceStorageId);
      normalizedBindings.push({ transactionId, invoiceStorageId });
    }

    const [mergedTransactions, invoices, existingBindings] = await Promise.all([
      getMergedTransactionsFromNormalized(ctx, args.userId, args.monthKey),
      listNormalizedInvoices(ctx, args.userId, args.monthKey),
      listNormalizedBindings(ctx, args.userId, args.monthKey),
    ]);

    const validTransactionIds = new Set(mergedTransactions.map((t) => t.id));
    const validInvoiceStorageIds = new Set(invoices.map((i) => i.storageId));

    for (const pair of normalizedBindings) {
      if (!validTransactionIds.has(pair.transactionId)) {
        return {
          status: "not_found" as const,
          error: `Transaction not found in month ${args.monthKey}: ${pair.transactionId}`,
        };
      }
      if (!validInvoiceStorageIds.has(pair.invoiceStorageId)) {
        return {
          status: "not_found" as const,
          error: `Invoice not found in month ${args.monthKey}: ${pair.invoiceStorageId}`,
        };
      }
    }

    const existingByTransaction = new Map<
      string,
      Doc<"transactionInvoiceBindings">
    >();
    const existingByInvoice = new Map<
      string,
      Doc<"transactionInvoiceBindings">
    >();
    for (const binding of existingBindings) {
      existingByTransaction.set(binding.transactionId, binding);
      if (
        binding.invoiceStorageId !== null &&
        binding.invoiceStorageId !== "NOT_NEEDED"
      ) {
        existingByInvoice.set(binding.invoiceStorageId, binding);
      }
    }

    const conflicts: Array<{
      reason: "transaction_already_bound" | "invoice_already_bound";
      requestedTransactionId: string;
      requestedInvoiceStorageId: Id<"_storage">;
      existingTransactionId: string;
      existingInvoiceStorageId: Id<"_storage"> | "NOT_NEEDED" | null;
    }> = [];

    const replacedByKey = new Map<
      string,
      {
        transactionId: string;
        invoiceStorageId: Id<"_storage"> | "NOT_NEEDED" | null;
      }
    >();

    for (const pair of normalizedBindings) {
      const txExisting = existingByTransaction.get(pair.transactionId);
      if (txExisting && txExisting.invoiceStorageId !== pair.invoiceStorageId) {
        conflicts.push({
          reason: "transaction_already_bound",
          requestedTransactionId: pair.transactionId,
          requestedInvoiceStorageId: pair.invoiceStorageId,
          existingTransactionId: txExisting.transactionId,
          existingInvoiceStorageId: txExisting.invoiceStorageId,
        });
        replacedByKey.set(txExisting._id, {
          transactionId: txExisting.transactionId,
          invoiceStorageId: txExisting.invoiceStorageId,
        });
      }

      const invExisting = existingByInvoice.get(pair.invoiceStorageId);
      if (invExisting && invExisting.transactionId !== pair.transactionId) {
        conflicts.push({
          reason: "invoice_already_bound",
          requestedTransactionId: pair.transactionId,
          requestedInvoiceStorageId: pair.invoiceStorageId,
          existingTransactionId: invExisting.transactionId,
          existingInvoiceStorageId: invExisting.invoiceStorageId,
        });
        replacedByKey.set(invExisting._id, {
          transactionId: invExisting.transactionId,
          invoiceStorageId: invExisting.invoiceStorageId,
        });
      }
    }

    if (conflicts.length > 0 && !args.force) {
      return {
        status: "conflict" as const,
        conflicts,
      };
    }

    const boundCount = await applyTransactionInvoiceBindingsCore(
      ctx,
      args.userId,
      {
        monthKey: args.monthKey,
        bindings: normalizedBindings,
      },
    );

    return {
      status: "bound" as const,
      boundCount,
      replacedBindings: [...replacedByKey.values()],
    };
  },
});

export const renameInvoiceForAgent = internalMutation({
  args: {
    userId: v.id("users"),
    monthKey: v.string(),
    rawStorageId: v.string(),
    invoiceId: v.optional(v.string()),
    name: v.string(),
  },
  handler: async (ctx, args) => {
    const storageId = ctx.db.system.normalizeId("_storage", args.rawStorageId);
    if (!storageId) {
      return null;
    }

    return await updateInvoiceNameCore(ctx, args.userId, {
      monthKey: args.monthKey,
      storageId,
      invoiceId: args.invoiceId,
      name: args.name,
    });
  },
});

export const getMonthHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const monthKey = parseMonthKey(url.searchParams.get("monthKey"));
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  const includeTextParam = url.searchParams.get("includeText");
  if (
    includeTextParam !== null &&
    includeTextParam !== "0" &&
    includeTextParam !== "1"
  ) {
    return jsonResponse({ error: "includeText must be 0 or 1" }, 400);
  }
  const includeText = includeTextParam === "1";

  const data = await ctx.runQuery(internal.agentApi.getMonthOverviewInternal, {
    userId: auth.userId,
    monthKey,
    includeText,
  });

  return jsonResponse(data, 200);
});

export const getInvoiceHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const monthKey = parseMonthKey(url.searchParams.get("monthKey"));
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  const invoiceId = url.searchParams.get("invoiceId")?.trim() || undefined;
  const rawStorageId = url.searchParams.get("storageId")?.trim() || undefined;
  if (!invoiceId && !rawStorageId) {
    return jsonResponse(
      { error: "Provide invoiceId or storageId query parameter" },
      400,
    );
  }

  const invoice = await ctx.runQuery(internal.agentApi.getInvoiceInternal, {
    userId: auth.userId,
    monthKey,
    invoiceId,
    rawStorageId,
  });

  if (!invoice) {
    return jsonResponse({ error: "Invoice not found" }, 404);
  }

  return jsonResponse(invoice, 200);
});

export const getFileHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const monthKey = parseMonthKey(url.searchParams.get("monthKey"));
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  const rawStorageId = url.searchParams.get("storageId")?.trim();
  if (!rawStorageId) {
    return jsonResponse({ error: "Missing storageId query parameter" }, 400);
  }

  const owned = await ctx.runQuery(
    internal.agentApi.checkFileOwnershipInternal,
    {
      userId: auth.userId,
      monthKey,
      rawStorageId,
    },
  );
  if (!owned) {
    return jsonResponse({ error: "File not found" }, 404);
  }

  const blob = await ctx.storage.get(owned.storageId);
  if (!blob) {
    return jsonResponse({ error: "Stored file missing" }, 404);
  }

  const fallbackType =
    owned.kind === "statement" && owned.fileType === "csv"
      ? "text/csv; charset=utf-8"
      : "application/octet-stream";

  return new Response(blob, {
    status: 200,
    headers: {
      "Content-Type": blob.type || fallbackType,
      "Content-Disposition": contentDispositionFileName(owned.fileName),
      "Cache-Control": "no-store",
    },
  });
});

async function readBoundedBody(
  request: Request,
): Promise<{ ok: true; buffer: ArrayBuffer } | { ok: false; response: Response }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      return {
        ok: false,
        response: jsonResponse(
          { error: `File exceeds ${MAX_UPLOAD_BYTES} byte limit` },
          413,
        ),
      };
    }
  }

  const buffer = await request.arrayBuffer();
  if (buffer.byteLength === 0) {
    return {
      ok: false,
      response: jsonResponse({ error: "Empty request body" }, 400),
    };
  }
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      response: jsonResponse(
        { error: `File exceeds ${MAX_UPLOAD_BYTES} byte limit` },
        413,
      ),
    };
  }

  return { ok: true, buffer };
}

export const uploadInvoiceHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const monthKey = parseMonthKey(url.searchParams.get("monthKey"));
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  const fileName = sanitizeFileName(url.searchParams.get("fileName"));
  if (!fileName) {
    return jsonResponse({ error: "Invalid or missing fileName" }, 400);
  }

  const body = await readBoundedBody(request);
  if (!body.ok) return body.response;

  const detectedType = detectStrictFileType(body.buffer);
  if (!detectedType) {
    return jsonResponse(
      {
        error:
          "Unsupported invoice file type; expected PDF, PNG, JPEG, or WEBP magic bytes",
      },
      400,
    );
  }

  const fileHash = await computeSha256Hex(body.buffer);
  const existingDuplicate = await ctx.runQuery(
    internal.agentApi.findDuplicateInvoiceInternal,
    {
      userId: auth.userId,
      monthKey,
      fileHash,
    },
  );
  if (existingDuplicate) {
    return jsonResponse(
      {
        error: "Duplicate invoice already exists for this month",
        ...existingDuplicate,
        fileHash,
      },
      409,
    );
  }

  const storageId = await ctx.storage.store(
    new Blob([body.buffer], { type: detectedType }),
  );

  try {
    const result = await ctx.runMutation(
      internal.agentApi.registerInvoiceForAgent,
      {
        userId: auth.userId,
        monthKey,
        storageId,
        fileName,
        fileHash,
      },
    );

    if (result.status === "duplicate") {
      await ctx.storage.delete(storageId);
      return jsonResponse(
        {
          error: "Duplicate invoice already exists for this month",
          duplicateInvoiceId: result.duplicateInvoiceId,
          duplicateStorageId: result.duplicateStorageId,
          fileHash,
        },
        409,
      );
    }

    return jsonResponse(
      {
        invoiceId: result.invoiceId,
        storageId: result.storageId,
        fileHash,
        mimeType: detectedType,
      },
      201,
    );
  } catch (error) {
    await ctx.storage.delete(storageId).catch(() => undefined);
    throw error;
  }
});

export const uploadStatementHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const monthKey = parseMonthKey(url.searchParams.get("monthKey"));
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  const fileName = sanitizeFileName(url.searchParams.get("fileName"));
  if (!fileName) {
    return jsonResponse({ error: "Invalid or missing fileName" }, 400);
  }

  const fileTypeParam = url.searchParams.get("fileType")?.trim().toLowerCase();
  if (fileTypeParam !== "pdf" && fileTypeParam !== "csv") {
    return jsonResponse(
      { error: "fileType query parameter must be pdf or csv" },
      400,
    );
  }
  const fileType: "pdf" | "csv" = fileTypeParam;

  const body = await readBoundedBody(request);
  if (!body.ok) return body.response;

  let parsedTransactions: Doc<"statementTransactions">["transaction"][] = [];
  if (fileType === "pdf") {
    if (detectStrictFileType(body.buffer) !== "application/pdf") {
      return jsonResponse(
        { error: "PDF statement does not match %PDF magic bytes" },
        400,
      );
    }
  } else {
    const bytes = new Uint8Array(body.buffer);
    if (bytes.includes(0)) {
      return jsonResponse(
        { error: "CSV statement contains binary NUL bytes" },
        400,
      );
    }
    let csvText: string;
    try {
      csvText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return jsonResponse(
        { error: "CSV statement is not valid UTF-8 text" },
        400,
      );
    }
    try {
      parsedTransactions = parseCsvTransactions(csvText);
    } catch (error) {
      return jsonResponse(
        {
          error:
            error instanceof Error ? error.message : "Failed to parse CSV",
        },
        400,
      );
    }
  }

  const fileHash = await computeSha256Hex(body.buffer);
  const existingDuplicate = await ctx.runQuery(
    internal.agentApi.findDuplicateStatementInternal,
    {
      userId: auth.userId,
      monthKey,
      fileHash,
    },
  );
  if (existingDuplicate) {
    return jsonResponse(
      {
        error: "Duplicate statement already exists for this month",
        ...existingDuplicate,
        fileHash,
      },
      409,
    );
  }

  const mimeType = fileType === "pdf" ? "application/pdf" : "text/csv";
  const storageId = await ctx.storage.store(
    new Blob([body.buffer], { type: mimeType }),
  );

  try {
    const result = await ctx.runMutation(
      internal.agentApi.registerStatementForAgent,
      {
        userId: auth.userId,
        monthKey,
        storageId,
        fileName,
        fileType,
        parsedTransactions,
        fileHash,
      },
    );

    if (result.status === "duplicate") {
      await ctx.storage.delete(storageId);
      return jsonResponse(
        {
          error: "Duplicate statement already exists for this month",
          duplicateStatementId: result.duplicateStatementId,
          duplicateStorageId: result.duplicateStorageId,
          fileHash,
        },
        409,
      );
    }

    return jsonResponse(
      {
        statementId: result.statementId,
        storageId: result.storageId,
        fileHash,
        fileType,
        transactionCount: parsedTransactions.length,
      },
      201,
    );
  } catch (error) {
    await ctx.storage.delete(storageId).catch(() => undefined);
    throw error;
  }
});

export const bindTransactionsHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonResponse({ error: "JSON body must be an object" }, 400);
  }

  const obj = payload as Record<string, unknown>;
  const monthKey = parseMonthKey(
    typeof obj.monthKey === "string" ? obj.monthKey : null,
  );
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  if (!Array.isArray(obj.bindings)) {
    return jsonResponse({ error: "bindings must be an array" }, 400);
  }

  const bindings: Array<{ transactionId: string; invoiceStorageId: string }> =
    [];
  for (const item of obj.bindings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return jsonResponse(
        {
          error:
            "Each binding must be { transactionId: string, invoiceStorageId: string }",
        },
        400,
      );
    }
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.transactionId !== "string" ||
      typeof entry.invoiceStorageId !== "string"
    ) {
      return jsonResponse(
        {
          error:
            "Each binding requires string transactionId and string invoiceStorageId (null unbind is not supported)",
        },
        400,
      );
    }
    bindings.push({
      transactionId: entry.transactionId,
      invoiceStorageId: entry.invoiceStorageId,
    });
  }

  if (obj.force !== undefined && typeof obj.force !== "boolean") {
    return jsonResponse({ error: "force must be a boolean" }, 400);
  }
  const force = obj.force === true;

  const result = await ctx.runMutation(
    internal.agentApi.bindTransactionsForAgent,
    {
      userId: auth.userId,
      monthKey,
      bindings,
      force,
    },
  );

  if (result.status === "invalid") {
    return jsonResponse({ error: result.error }, 400);
  }
  if (result.status === "not_found") {
    return jsonResponse({ error: result.error }, 404);
  }
  if (result.status === "conflict") {
    return jsonResponse(
      {
        error:
          "Existing binding conflict; re-submit with force: true to overwrite",
        conflicts: result.conflicts,
      },
      409,
    );
  }

  return jsonResponse(
    {
      boundCount: result.boundCount,
      replacedBindings: result.replacedBindings,
    },
    200,
  );
});

export const renameInvoiceHttp = httpAction(async (ctx, request) => {
  const auth = await authenticateAgentRequest(ctx, request);
  if (!auth.ok) return auth.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonResponse({ error: "JSON body must be an object" }, 400);
  }

  const obj = payload as Record<string, unknown>;
  const monthKey = parseMonthKey(
    typeof obj.monthKey === "string" ? obj.monthKey : null,
  );
  if (!monthKey) {
    return jsonResponse({ error: "Invalid or missing monthKey (YYYY-MM)" }, 400);
  }

  const rawStorageId =
    typeof obj.storageId === "string" ? obj.storageId.trim() : "";
  if (!rawStorageId) {
    return jsonResponse({ error: "Missing storageId" }, 400);
  }

  if (obj.invoiceId !== undefined && typeof obj.invoiceId !== "string") {
    return jsonResponse({ error: "invoiceId must be a string" }, 400);
  }
  const invoiceId = obj.invoiceId?.trim() || undefined;

  const trimmedName = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!trimmedName) {
    return jsonResponse({ error: "name must be a non-empty string" }, 400);
  }

  const updated = await ctx.runMutation(
    internal.agentApi.renameInvoiceForAgent,
    {
      userId: auth.userId,
      monthKey,
      rawStorageId,
      invoiceId,
      name: trimmedName,
    },
  );

  if (!updated) {
    return jsonResponse({ error: "Invoice not found" }, 404);
  }

  return jsonResponse(updated, 200);
});

export function registerAgentHttpRoutes(http: HttpRouter): void {
  http.route({
    path: "/api/agent/month",
    method: "GET",
    handler: getMonthHttp,
  });
  http.route({
    path: "/api/agent/invoice",
    method: "GET",
    handler: getInvoiceHttp,
  });
  http.route({
    path: "/api/agent/file",
    method: "GET",
    handler: getFileHttp,
  });
  http.route({
    path: "/api/agent/invoices",
    method: "POST",
    handler: uploadInvoiceHttp,
  });
  http.route({
    path: "/api/agent/statements",
    method: "POST",
    handler: uploadStatementHttp,
  });
  http.route({
    path: "/api/agent/bindings",
    method: "POST",
    handler: bindTransactionsHttp,
  });
  http.route({
    path: "/api/agent/invoices/name",
    method: "PATCH",
    handler: renameInvoiceHttp,
  });
}
