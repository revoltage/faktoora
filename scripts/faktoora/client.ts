import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROD_API_URL = "https://confident-lyrebird-113.convex.site";
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const ALLOWED_INVOICE_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

export const ALLOWED_STATEMENT_EXTENSIONS = new Set([".pdf", ".csv"]);

export const DEFAULT_ALLOWED_DOWNLOAD_ROOTS = [
  path.join(os.homedir(), "lifespace", "company"),
  path.join(os.homedir(), "lifespace", "personal"),
  "/tmp2",
];

export class FaktooraApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "FaktooraApiError";
    this.status = status;
    this.body = body;
  }
}

export type FaktooraClientOptions = {
  token?: string;
  apiUrl?: string;
  dev?: boolean;
  fetchImpl?: typeof fetch;
  allowedDownloadRoots?: string[];
};

export type MonthSummary = {
  invoiceCount: number;
  uniqueInvoiceCount: number;
  statementCount: number;
  transactionCount: number;
  unmatchedExpenseCount: number;
  missingVatCount: number;
  duplicateCount: number;
  analysisErrorCount: number;
  pendingAnalysisCount: number;
};

export type StatementCoverage = {
  statementCount: number;
  csvStatementCount: number;
  pdfStatementCount: number;
  transactionCount: number;
  earliestDate: string | null;
  latestDate: string | null;
};

export type AgentMonthResponse = {
  monthKey: string;
  incomingInvoices: Array<Record<string, unknown>>;
  statements: Array<Record<string, unknown>>;
  transactionInvoiceBindings: Array<Record<string, unknown>>;
  mergedTransactions: Array<Record<string, unknown>>;
  unmatchedTransactions: Array<Record<string, unknown>>;
  statementCoverage: StatementCoverage;
  summary: MonthSummary;
};

export type BindingPair = {
  transactionId: string;
  invoiceStorageId: string;
};

function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function hasSlipboxSegment(resolvedPath: string): boolean {
  return resolvedPath.split(path.sep).includes(".slipbox");
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveWithNearestExistingAncestor(absPath: string): string {
  const trailingSegments: string[] = [];
  let cursor = absPath;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    trailingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realAncestor = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return trailingSegments.length > 0
    ? path.join(realAncestor, ...trailingSegments)
    : realAncestor;
}

export function resolveDownloadDestination(
  destPath: string,
  allowedRoots: string[] = DEFAULT_ALLOWED_DOWNLOAD_ROOTS,
  overwrite = false,
): string {
  if (!destPath || !destPath.trim()) {
    throw new Error("destPath must be a non-empty file path");
  }

  const expanded = path.resolve(expandHome(destPath.trim()));
  if (hasSlipboxSegment(expanded)) {
    throw new Error(
      `Refusing to write inside .slipbox/: ${destPath} (books must stay out of the slip-box repo)`,
    );
  }

  // If the target itself already exists (including symlinks), fail early unless overwrite is set.
  let targetExists = false;
  try {
    fs.lstatSync(expanded);
    targetExists = true;
  } catch {
    targetExists = false;
  }

  if (targetExists && !overwrite) {
    throw new Error(
      `Destination already exists (refusing to overwrite by default): ${expanded}`,
    );
  }

  const resolvedTarget = resolveWithNearestExistingAncestor(expanded);
  if (hasSlipboxSegment(resolvedTarget)) {
    throw new Error(
      `Refusing to write through symlink into .slipbox/: ${destPath} -> ${resolvedTarget}`,
    );
  }

  const normalizedRoots = allowedRoots.map((root) => {
    const absRoot = path.resolve(expandHome(root));
    return resolveWithNearestExistingAncestor(absRoot);
  });

  const insideAllowed = normalizedRoots.some((root) =>
    isPathInsideRoot(resolvedTarget, root),
  );
  if (!insideAllowed) {
    throw new Error(
      `Refusing to write outside allowed roots (${normalizedRoots.join(", ")}): ${resolvedTarget}`,
    );
  }

  return resolvedTarget;
}

export function resolveApiUrl(options?: {
  apiUrl?: string;
  dev?: boolean;
  env?: NodeJS.ProcessEnv;
  envLocalPath?: string;
}): string {
  const env = options?.env ?? process.env;
  const explicit = options?.apiUrl?.trim() || env.FAKTOORA_API_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }

  if (options?.dev) {
    const envLocalPath =
      options.envLocalPath ?? path.resolve(process.cwd(), ".env.local");
    if (!fs.existsSync(envLocalPath)) {
      throw new Error(
        `--dev requested, but ${envLocalPath} was not found; pass --api-url or set FAKTOORA_API_URL`,
      );
    }
    const content = fs.readFileSync(envLocalPath, "utf8");
    const match = /^(?:VITE_CONVEX_URL|CONVEX_URL)\s*=\s*(.+)$/m.exec(content);
    const rawUrl = match?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (!rawUrl) {
      throw new Error(
        `--dev requested, but neither VITE_CONVEX_URL nor CONVEX_URL found in ${envLocalPath}`,
      );
    }
    return rawUrl
      .replace(/\.convex\.cloud(\/?)$/, ".convex.site")
      .replace(/\/+$/, "");
  }

  return PROD_API_URL;
}

function assertMonthKey(monthKey: string): string {
  const trimmed = monthKey.trim();
  if (!MONTH_KEY_RE.test(trimmed)) {
    throw new Error(`Invalid monthKey "${monthKey}"; expected YYYY-MM`);
  }
  return trimmed;
}

function readLocalFileForUpload(
  filePath: string,
  allowedExtensions: Set<string>,
): { bytes: Buffer; fileName: string; ext: string } {
  const absPath = path.resolve(expandHome(filePath));
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${absPath}`);
  }
  if (stat.size === 0) {
    throw new Error(`File is empty: ${absPath}`);
  }
  if (stat.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      `File exceeds ${MAX_UPLOAD_BYTES} byte upload limit (${stat.size} bytes): ${absPath}`,
    );
  }

  const ext = path.extname(absPath).toLowerCase();
  if (!allowedExtensions.has(ext)) {
    throw new Error(
      `Unsupported file extension "${ext || "(none)"}"; allowed: ${[...allowedExtensions].join(", ")}`,
    );
  }

  return {
    bytes: fs.readFileSync(absPath),
    fileName: path.basename(absPath),
    ext,
  };
}

export class FaktooraClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly allowedDownloadRoots: string[];

  constructor(options: FaktooraClientOptions = {}) {
    this.baseUrl = resolveApiUrl({ apiUrl: options.apiUrl, dev: options.dev });
    const token = options.token?.trim() || process.env.FAKTOORA_AGENT_TOKEN?.trim();
    if (!token) {
      throw new Error(
        "Missing FAKTOORA_AGENT_TOKEN in environment (run via Aegis exec)",
      );
    }
    this.token = token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.allowedDownloadRoots =
      options.allowedDownloadRoots ?? DEFAULT_ALLOWED_DOWNLOAD_ROOTS;
  }

  private async requestJson<T>(
    pathWithQuery: string,
    init: RequestInit = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);

    const response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
      ...init,
      headers,
      redirect: "error",
    });

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      const errorMessage =
        parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        typeof (parsed as { error: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `Faktoora API error (HTTP ${response.status})`;
      throw new FaktooraApiError(errorMessage, response.status, parsed);
    }

    return parsed as T;
  }

  async getMonth(
    monthKey: string,
    options?: { includeText?: boolean },
  ): Promise<AgentMonthResponse> {
    const key = assertMonthKey(monthKey);
    const params = new URLSearchParams({
      monthKey: key,
      includeText: options?.includeText ? "1" : "0",
    });
    return await this.requestJson<AgentMonthResponse>(
      `/api/agent/month?${params.toString()}`,
    );
  }

  async getUnmatched(monthKey: string) {
    const month = await this.getMonth(monthKey, { includeText: false });
    return {
      monthKey: month.monthKey,
      statementCoverage: month.statementCoverage,
      summary: month.summary,
      unmatchedTransactions: month.unmatchedTransactions,
    };
  }

  async getInvoice(
    monthKey: string,
    query: { invoiceId?: string; storageId?: string },
  ): Promise<Record<string, unknown>> {
    const key = assertMonthKey(monthKey);
    if (!query.invoiceId && !query.storageId) {
      throw new Error("Provide invoiceId or storageId");
    }
    const params = new URLSearchParams({ monthKey: key });
    if (query.invoiceId) params.set("invoiceId", query.invoiceId);
    if (query.storageId) params.set("storageId", query.storageId);
    return await this.requestJson<Record<string, unknown>>(
      `/api/agent/invoice?${params.toString()}`,
    );
  }

  async downloadFile(
    monthKey: string,
    storageId: string,
    destPath: string,
    options?: { overwrite?: boolean },
  ): Promise<{ destPath: string; bytesWritten: number; contentType: string }> {
    const key = assertMonthKey(monthKey);
    const trimmedStorageId = storageId.trim();
    if (!trimmedStorageId) {
      throw new Error("storageId must be non-empty");
    }

    const overwrite = options?.overwrite === true;
    const resolvedDest = resolveDownloadDestination(
      destPath,
      this.allowedDownloadRoots,
      overwrite,
    );

    const params = new URLSearchParams({
      monthKey: key,
      storageId: trimmedStorageId,
    });
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/agent/file?${params.toString()}`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
        redirect: "error",
      },
    );

    if (!response.ok) {
      const text = await response.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // leave as text
      }
      throw new FaktooraApiError(
        `Failed to download file (HTTP ${response.status})`,
        response.status,
        parsed,
      );
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
    fs.writeFileSync(resolvedDest, bytes, { flag: overwrite ? "w" : "wx" });

    return {
      destPath: resolvedDest,
      bytesWritten: bytes.byteLength,
      contentType:
        response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async uploadInvoice(
    monthKey: string,
    filePath: string,
    options?: { fileName?: string },
  ): Promise<{
    invoiceId: string;
    storageId: string;
    fileHash: string;
    mimeType: string;
  }> {
    const key = assertMonthKey(monthKey);
    const { bytes, fileName } = readLocalFileForUpload(
      filePath,
      ALLOWED_INVOICE_EXTENSIONS,
    );
    const params = new URLSearchParams({
      monthKey: key,
      fileName: options?.fileName?.trim() || fileName,
    });

    return await this.requestJson(
      `/api/agent/invoices?${params.toString()}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(bytes),
      },
    );
  }

  async uploadStatement(
    monthKey: string,
    filePath: string,
    options?: { fileName?: string; fileType?: "pdf" | "csv" },
  ): Promise<{
    statementId: string;
    storageId: string;
    fileHash: string;
    fileType: "pdf" | "csv";
    transactionCount: number;
  }> {
    const key = assertMonthKey(monthKey);
    const { bytes, fileName, ext } = readLocalFileForUpload(
      filePath,
      ALLOWED_STATEMENT_EXTENSIONS,
    );
    const fileType: "pdf" | "csv" =
      options?.fileType ?? (ext === ".csv" ? "csv" : "pdf");
    const params = new URLSearchParams({
      monthKey: key,
      fileName: options?.fileName?.trim() || fileName,
      fileType,
    });

    return await this.requestJson(
      `/api/agent/statements?${params.toString()}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(bytes),
      },
    );
  }

  async bindTransactions(
    monthKey: string,
    bindings: BindingPair[],
    options?: { force?: boolean },
  ): Promise<{
    boundCount: number;
    replacedBindings: Array<{
      transactionId: string;
      invoiceStorageId: string | null;
    }>;
  }> {
    const key = assertMonthKey(monthKey);
    return await this.requestJson("/api/agent/bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        monthKey: key,
        bindings,
        force: options?.force === true,
      }),
    });
  }

  async renameInvoice(
    monthKey: string,
    args: { storageId: string; invoiceId?: string; name: string },
  ): Promise<{ invoiceId: string; storageId: string; name: string }> {
    const key = assertMonthKey(monthKey);
    return await this.requestJson("/api/agent/invoices/name", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        monthKey: key,
        storageId: args.storageId,
        invoiceId: args.invoiceId,
        name: args.name,
      }),
    });
  }
}
