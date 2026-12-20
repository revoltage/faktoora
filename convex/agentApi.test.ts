import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getFunctionName } from "convex/server";
import type { FunctionReference } from "convex/server";
import {
  bindTransactionsForAgent,
  bindTransactionsHttp,
  checkFileOwnershipInternal,
  computeSha256Hex,
  findDuplicateInvoiceInternal,
  findDuplicateStatementInternal,
  getFileHttp,
  getInvoiceHttp,
  getInvoiceInternal,
  getMonthHttp,
  getMonthOverviewInternal,
  MAX_UPLOAD_BYTES,
  registerInvoiceForAgent,
  registerStatementForAgent,
  renameInvoiceForAgent,
  renameInvoiceHttp,
  resolvePinnedUser,
  uploadInvoiceHttp,
  uploadStatementHttp,
} from "./agentApi";
import { createEmptyAnalysis, createEmptyParsing } from "./monthData";

const USER_ID = "users:owner";
const OTHER_USER_ID = "users:other";
const ANON_USER_ID = "users:anon";
const VALID_TOKEN = "test-secret-token-value-1234567890";

const CSV_HEADERS = [
  "Started Date",
  "Completed Date",
  "ID",
  "Type",
  "State",
  "Description",
  "Reference",
  "Payer",
  "Card Number",
  "Card Label",
  "Card State",
  "Orig Currency",
  "Orig Amount",
  "Payment Currency",
  "Amount",
  "Total Amount",
  "Exchange Rate",
  "Fee",
  "Fee Currency",
  "Balance",
  "Account",
  "Beneficiary Account Number",
  "Beneficiary Sort Code",
  "Beneficiary IBAN",
  "Beneficiary BIC",
  "MCC",
  "Related Transaction ID",
  "Spend Program",
];

type Row = Record<string, unknown> & { _id: string; _creationTime: number };
type TableSeed = Record<
  string,
  Array<Record<string, unknown> & { _id: string }>
>;

type IndexBuilder = {
  eq(field: string, value: unknown): IndexBuilder;
};

type CallableInternal = {
  _handler(ctx: never, args: Record<string, unknown>): Promise<unknown>;
};

type CallableHttp = {
  _handler(ctx: never, request: Request): Promise<Response>;
};

class FakeQuery {
  constructor(private readonly rows: Row[]) {}

  withIndex(_name: string, buildRange: (q: IndexBuilder) => unknown) {
    const constraints: Array<{ field: string; value: unknown }> = [];
    const builder: IndexBuilder = {
      eq(field, value) {
        constraints.push({ field, value });
        return builder;
      },
    };
    buildRange(builder);
    return new FakeQuery(
      this.rows.filter((row) =>
        constraints.every(({ field, value }) => Object.is(row[field], value)),
      ),
    );
  }

  async collect() {
    return [...this.rows];
  }

  async first() {
    return this.rows[0] ?? null;
  }

  async unique() {
    if (this.rows.length > 1) {
      throw new Error("Expected unique query result");
    }
    return this.rows[0] ?? null;
  }
}

class FakeDb {
  private readonly tables = new Map<string, Row[]>();
  private readonly counters = new Map<string, number>();

  readonly system = {
    normalizeId: (tableName: string, id: string): string | null => {
      if (typeof id !== "string" || !id.startsWith(`${tableName}:`)) {
        return null;
      }
      return id;
    },
  };

  constructor(seed: TableSeed = {}) {
    for (const [table, rows] of Object.entries(seed)) {
      this.tables.set(
        table,
        rows.map((row, index) => ({ _creationTime: index + 1, ...row })),
      );
    }
  }

  normalizeId(tableName: string, id: string): string | null {
    if (typeof id !== "string" || !id.startsWith(`${tableName}:`)) {
      return null;
    }
    return id;
  }

  table(tableName: string) {
    return this.rows(tableName);
  }

  query(tableName: string) {
    return new FakeQuery(this.rows(tableName));
  }

  async get(id: string) {
    const colon = id.indexOf(":");
    if (colon === -1) return null;
    const tableName = id.slice(0, colon);
    return this.rows(tableName).find((row) => row._id === id) ?? null;
  }

  async insert(tableName: string, value: Record<string, unknown>) {
    const next = (this.counters.get(tableName) ?? 0) + 1;
    this.counters.set(tableName, next);
    const row: Row = {
      _id: `${tableName}:${next}`,
      _creationTime: next,
      ...value,
    };
    this.rows(tableName).push(row);
    return row._id;
  }

  async patch(id: string, value: Record<string, unknown>) {
    const tableName = id.slice(0, id.indexOf(":"));
    const row = this.rows(tableName).find((candidate) => candidate._id === id);
    if (!row) throw new Error(`No row for id ${id}`);
    Object.assign(row, value);
  }

  async delete(id: string) {
    const tableName = id.slice(0, id.indexOf(":"));
    const rows = this.rows(tableName);
    const index = rows.findIndex((row) => row._id === id);
    if (index !== -1) rows.splice(index, 1);
  }

  private rows(tableName: string) {
    let rows = this.tables.get(tableName);
    if (!rows) {
      rows = [];
      this.tables.set(tableName, rows);
    }
    return rows;
  }
}

const INTERNAL_DISPATCH: Record<string, CallableInternal> = {
  "agentApi:resolvePinnedUser":
    resolvePinnedUser as unknown as CallableInternal,
  "agentApi:getMonthOverviewInternal":
    getMonthOverviewInternal as unknown as CallableInternal,
  "agentApi:getInvoiceInternal":
    getInvoiceInternal as unknown as CallableInternal,
  "agentApi:checkFileOwnershipInternal":
    checkFileOwnershipInternal as unknown as CallableInternal,
  "agentApi:findDuplicateInvoiceInternal":
    findDuplicateInvoiceInternal as unknown as CallableInternal,
  "agentApi:findDuplicateStatementInternal":
    findDuplicateStatementInternal as unknown as CallableInternal,
  "agentApi:registerInvoiceForAgent":
    registerInvoiceForAgent as unknown as CallableInternal,
  "agentApi:registerStatementForAgent":
    registerStatementForAgent as unknown as CallableInternal,
  "agentApi:bindTransactionsForAgent":
    bindTransactionsForAgent as unknown as CallableInternal,
  "agentApi:renameInvoiceForAgent":
    renameInvoiceForAgent as unknown as CallableInternal,
};

function createTestHarness(seed: TableSeed = {}) {
  const db = new FakeDb({
    users: [
      { _id: USER_ID, isAnonymous: false },
      { _id: OTHER_USER_ID, isAnonymous: false },
      { _id: ANON_USER_ID, isAnonymous: true },
    ],
    ...seed,
  });

  const blobs = new Map<string, Blob>();
  let storageCounter = 100;
  const storedIds: string[] = [];
  const deletedStorageIds: string[] = [];
  const scheduledCalls: Array<{ fn: unknown; args: unknown }> = [];
  let getUrlCalls = 0;

  const storage = {
    async store(blob: Blob) {
      storageCounter++;
      const id = `_storage:stored-${storageCounter}`;
      blobs.set(id, blob);
      storedIds.push(id);
      return id;
    },
    async get(id: string) {
      return blobs.get(id) ?? null;
    },
    async delete(id: string) {
      deletedStorageIds.push(id);
      blobs.delete(id);
    },
    async getUrl() {
      getUrlCalls++;
      return "https://should-never-be-called.convex.cloud/file";
    },
  };

  const dbCtx = {
    db,
    storage,
    scheduler: {
      async runAfter(_delay: number, fn: unknown, args: unknown) {
        scheduledCalls.push({ fn, args });
      },
    },
  };

  const actionCtx = {
    storage,
    async runQuery(
      ref: FunctionReference<"query", "internal">,
      args: Record<string, unknown>,
    ) {
      const name = getFunctionName(ref);
      const target = INTERNAL_DISPATCH[name];
      if (!target) throw new Error(`Unknown internal query: ${name}`);
      return await target._handler(dbCtx as never, args);
    },
    async runMutation(
      ref: FunctionReference<"mutation", "internal">,
      args: Record<string, unknown>,
    ) {
      const name = getFunctionName(ref);
      const target = INTERNAL_DISPATCH[name];
      if (!target) throw new Error(`Unknown internal mutation: ${name}`);
      return await target._handler(dbCtx as never, args);
    },
  };

  return {
    db,
    blobs,
    storedIds,
    deletedStorageIds,
    scheduledCalls,
    getUrlCallCount: () => getUrlCalls,
    callHttp: async (endpoint: unknown, request: Request) =>
      await (endpoint as CallableHttp)._handler(actionCtx as never, request),
  };
}

function authedRequest(
  path: string,
  init: RequestInit = {},
  token: string | null = VALID_TOKEN,
): Request {
  const headers = new Headers(init.headers);
  if (token !== null) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return new Request(`https://example.convex.site${path}`, {
    ...init,
    headers,
  });
}

function makeTx(overrides: Record<string, string> = {}) {
  return {
    id: "tx-1",
    dateStarted: "2026-03-05 10:00:00",
    dateCompleted: "2026-03-05 10:00:05",
    type: "CARD_PAYMENT",
    state: "COMPLETED",
    description: "Acme Cloud",
    reference: "",
    payer: "",
    cardNumber: "1234",
    cardLabel: "",
    cardState: "",
    origCurrency: "EUR",
    origAmount: "-42.00",
    paymentCurrency: "EUR",
    amount: "-42.00",
    totalAmount: "-42.00",
    exchangeRate: "",
    fee: "0.00",
    feeCurrency: "EUR",
    balance: "1000.00",
    account: "EUR",
    beneficiaryAccountNumber: "",
    beneficiarySortCode: "",
    beneficiaryIban: "",
    beneficiaryBic: "",
    mcc: "",
    relatedTransactionId: "",
    spendProgram: "",
    ...overrides,
  };
}

function makeCsv(rows: Array<Record<string, string>>): string {
  const headerLine = CSV_HEADERS.join(",");
  const fieldByHeader: Record<string, string> = {
    "Started Date": "dateStarted",
    "Completed Date": "dateCompleted",
    ID: "id",
    Type: "type",
    State: "state",
    Description: "description",
    Reference: "reference",
    Payer: "payer",
    "Card Number": "cardNumber",
    "Card Label": "cardLabel",
    "Card State": "cardState",
    "Orig Currency": "origCurrency",
    "Orig Amount": "origAmount",
    "Payment Currency": "paymentCurrency",
    Amount: "amount",
    "Total Amount": "totalAmount",
    "Exchange Rate": "exchangeRate",
    Fee: "fee",
    "Fee Currency": "feeCurrency",
    Balance: "balance",
    Account: "account",
    "Beneficiary Account Number": "beneficiaryAccountNumber",
    "Beneficiary Sort Code": "beneficiarySortCode",
    "Beneficiary IBAN": "beneficiaryIban",
    "Beneficiary BIC": "beneficiaryBic",
    MCC: "mcc",
    "Related Transaction ID": "relatedTransactionId",
    "Spend Program": "spendProgram",
  };
  const dataLines = rows.map((row) =>
    CSV_HEADERS.map((h) => row[fieldByHeader[h]] ?? "").join(","),
  );
  return [headerLine, ...dataLines].join("\n");
}

function pdfBytes(tag = "1"): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.7\n% sample invoice ${tag}\n`);
}

function pngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
}

describe("scoped agent HTTP API", () => {
  const savedToken = process.env.AGENT_API_TOKEN;
  const savedUserId = process.env.AGENT_API_USER_ID;

  beforeEach(() => {
    process.env.AGENT_API_TOKEN = VALID_TOKEN;
    process.env.AGENT_API_USER_ID = USER_ID;
  });

  afterEach(() => {
    if (savedToken === undefined) delete process.env.AGENT_API_TOKEN;
    else process.env.AGENT_API_TOKEN = savedToken;

    if (savedUserId === undefined) delete process.env.AGENT_API_USER_ID;
    else process.env.AGENT_API_USER_ID = savedUserId;
  });

  describe("auth and fail-closed boundary", () => {
    test("returns 503 when AGENT_API_TOKEN or AGENT_API_USER_ID is unset", async () => {
      const h = createTestHarness();
      delete process.env.AGENT_API_TOKEN;
      const res1 = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03"),
      );
      expect(res1.status).toBe(503);

      process.env.AGENT_API_TOKEN = VALID_TOKEN;
      delete process.env.AGENT_API_USER_ID;
      const res2 = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03"),
      );
      expect(res2.status).toBe(503);
    });

    test("returns 503 when AGENT_API_USER_ID is malformed or anonymous", async () => {
      const h = createTestHarness();

      process.env.AGENT_API_USER_ID = "not-a-valid-user-id";
      const resBad = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03"),
      );
      expect(resBad.status).toBe(503);

      process.env.AGENT_API_USER_ID = ANON_USER_ID;
      const resAnon = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03"),
      );
      expect(resAnon.status).toBe(503);
    });

    test("returns 401 when bearer token is missing or wrong", async () => {
      const h = createTestHarness();
      const missing = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03", {}, null),
      );
      expect(missing.status).toBe(401);

      const wrong = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03", {}, "wrong-token"),
      );
      expect(wrong.status).toBe(401);
    });

    test("rejects invalid monthKey with 400", async () => {
      const h = createTestHarness();
      const res = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-13"),
      );
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/agent/month and GET /api/agent/invoice", () => {
    test("omits file URLs, strips parsedText by default, and computes exact summary counts", async () => {
      const h = createTestHarness({
        userSettings: [
          {
            _id: "userSettings:1",
            userId: USER_ID,
            vatId: "BG207654321",
            updatedAt: 1,
          },
        ],
        incomingInvoices: [
          // 1. Complete, VAT found
          {
            _id: "incomingInvoices:1",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-ok",
            storageId: "_storage:inv-ok",
            fileName: "acme.pdf",
            name: "Acme",
            uploadedAt: 100,
            analysis: {
              date: { value: "2026-03-05", error: null, lastUpdated: 200 },
              sender: { value: "Acme", error: null, lastUpdated: 200 },
              amount: { value: "42.00 EUR", error: null, lastUpdated: 200 },
              parsedText: {
                value: "Invoice for BG207654321 total 42 EUR",
                error: null,
                lastUpdated: 200,
              },
              analysisBigError: null,
            },
            parsing: {
              parsedText: {
                value: "Classic text BG207654321",
                error: null,
                lastUpdated: 200,
              },
            },
          },
          // 2. Missing VAT + per-field LLM error (analysisBigError is null!)
          {
            _id: "incomingInvoices:2",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-err",
            storageId: "_storage:inv-err",
            fileName: "broken.pdf",
            name: "Broken",
            uploadedAt: 90,
            analysis: {
              date: { value: null, error: "LLM timeout", lastUpdated: 200 },
              sender: { value: null, error: "LLM timeout", lastUpdated: 200 },
              amount: { value: null, error: "LLM timeout", lastUpdated: 200 },
              parsedText: {
                value: null,
                error: "LLM timeout",
                lastUpdated: 200,
              },
              analysisBigError: null,
            },
            parsing: {
              parsedText: {
                value: "Plain PDF without VAT ID",
                error: null,
                lastUpdated: 200,
              },
            },
          },
          // 3. Duplicate of inv-err: must NOT inflate missingVatCount or analysisErrorCount
          {
            _id: "incomingInvoices:3",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-dup",
            storageId: "_storage:inv-err",
            fileName: "broken-copy.pdf",
            name: "Broken Copy",
            isDuplicate: true,
            duplicateOfStorageId: "_storage:inv-err",
            uploadedAt: 80,
            analysis: {
              date: { value: null, error: "LLM timeout", lastUpdated: 200 },
              sender: { value: null, error: "LLM timeout", lastUpdated: 200 },
              amount: { value: null, error: "LLM timeout", lastUpdated: 200 },
              parsedText: {
                value: null,
                error: "LLM timeout",
                lastUpdated: 200,
              },
              analysisBigError: null,
            },
            parsing: {
              parsedText: {
                value: "Plain PDF without VAT ID",
                error: null,
                lastUpdated: 200,
              },
            },
          },
          // 4. Fresh upload with pending analysis
          {
            _id: "incomingInvoices:4",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-pending",
            storageId: "_storage:inv-pending",
            fileName: "fresh.pdf",
            name: "Fresh",
            uploadedAt: 110,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
        ],
        statements: [
          {
            _id: "statements:1",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            storageId: "_storage:stmt-1",
            fileName: "revolut-eur.csv",
            fileType: "csv",
            uploadedAt: 50,
          },
        ],
        statementTransactions: [
          // Unmatched card payment -> needs invoice
          {
            _id: "statementTransactions:1",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            transactionId: "tx-card-unmatched",
            transaction: makeTx({
              id: "tx-card-unmatched",
              dateCompleted: "2026-03-04 12:00:00",
              amount: "-25.00",
            }),
            createdAt: 1,
          },
          // Bound card payment -> matched
          {
            _id: "statementTransactions:2",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            transactionId: "tx-card-bound",
            transaction: makeTx({
              id: "tx-card-bound",
              dateCompleted: "2026-03-20 12:00:00",
              amount: "-42.00",
            }),
            createdAt: 2,
          },
          // Excluded rows: EXCHANGE, FEE, positive amount, Revolut Business Fee
          {
            _id: "statementTransactions:3",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            transactionId: "tx-exchange",
            transaction: makeTx({
              id: "tx-exchange",
              type: "EXCHANGE",
              amount: "-100.00",
            }),
            createdAt: 3,
          },
          {
            _id: "statementTransactions:4",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            transactionId: "tx-fee",
            transaction: makeTx({
              id: "tx-fee",
              type: "CARD_PAYMENT",
              description: "Revolut Business Fee",
              amount: "-10.00",
            }),
            createdAt: 4,
          },
          {
            _id: "statementTransactions:5",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            transactionId: "tx-income",
            transaction: makeTx({
              id: "tx-income",
              type: "CARD_PAYMENT",
              amount: "50.00",
            }),
            createdAt: 5,
          },
        ],
        manualTransactions: [
          {
            _id: "manualTransactions:rec1",
            userId: USER_ID,
            name: "Internet bill",
            amount: "-30.00",
            currency: "BGN",
            recurring: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        transactionInvoiceBindings: [
          {
            _id: "transactionInvoiceBindings:1",
            userId: USER_ID,
            monthKey: "2026-03",
            transactionId: "tx-card-bound",
            invoiceStorageId: "_storage:inv-ok",
            boundAt: 300,
          },
        ],
      });

      const res = await h.callHttp(
        getMonthHttp,
        authedRequest("/api/agent/month?monthKey=2026-03"),
      );
      expect(res.status).toBe(200);
      expect(h.getUrlCallCount()).toBe(0);

      const data = await res.json();
      expect(data.incomingInvoices.every((i: any) => !("url" in i))).toBe(true);
      expect(data.statements.every((s: any) => !("url" in s))).toBe(true);

      const okInvoice = data.incomingInvoices.find(
        (i: any) => i.invoiceId === "inv-ok",
      );
      expect(okInvoice.analysis.parsedText.value).toBeNull();
      expect(okInvoice.analysis.parsedText.omitted).toBe(true);
      expect(okInvoice.parsing.parsedText.value).toBeNull();
      expect(okInvoice.parsing.parsedText.omitted).toBe(true);
      expect(okInvoice.vatStatus).toBe("found");

      expect(data.summary).toEqual({
        invoiceCount: 4,
        uniqueInvoiceCount: 3,
        statementCount: 1,
        transactionCount: 6,
        unmatchedExpenseCount: 2, // tx-card-unmatched + recurring manual Internet bill
        missingVatCount: 1, // inv-err only (inv-dup excluded)
        duplicateCount: 1,
        analysisErrorCount: 1, // inv-err only (inv-dup excluded)
        pendingAnalysisCount: 1, // inv-pending
      });
      expect(data.unmatchedTransactions.map((t: any) => t.id)).toEqual([
        "tx-card-unmatched",
        "manual_transaction_manualTransactions:rec1",
      ]);
      expect(data.statementCoverage).toEqual({
        statementCount: 1,
        csvStatementCount: 1,
        pdfStatementCount: 0,
        transactionCount: 5,
        earliestDate: "2026-03-04 12:00:00",
        latestDate: "2026-03-20 12:00:00",
      });

      // GET /invoice returns full parsedText and still no url; cross-month returns 404
      const invRes = await h.callHttp(
        getInvoiceHttp,
        authedRequest("/api/agent/invoice?monthKey=2026-03&invoiceId=inv-ok"),
      );
      expect(invRes.status).toBe(200);
      const invBody = await invRes.json();
      expect("url" in invBody).toBe(false);
      expect(invBody.analysis.parsedText.value).toContain("BG207654321");

      const wrongMonthRes = await h.callHttp(
        getInvoiceHttp,
        authedRequest("/api/agent/invoice?monthKey=2026-04&invoiceId=inv-ok"),
      );
      expect(wrongMonthRes.status).toBe(404);
    });
  });

  describe("GET /api/agent/file", () => {
    test("streams owned file and blocks cross-month or foreign storageId", async () => {
      const h = createTestHarness({
        incomingInvoices: [
          {
            _id: "incomingInvoices:1",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-1",
            storageId: "_storage:owned-pdf",
            fileName: "vendor-invoice.pdf",
            uploadedAt: 10,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
          {
            _id: "incomingInvoices:2",
            userId: OTHER_USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-other",
            storageId: "_storage:other-user-pdf",
            fileName: "secret.pdf",
            uploadedAt: 10,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
        ],
      });
      const bytes = pdfBytes("owned");
      h.blobs.set(
        "_storage:owned-pdf",
        new Blob([bytes], { type: "application/pdf" }),
      );
      h.blobs.set(
        "_storage:other-user-pdf",
        new Blob([pdfBytes("other")], { type: "application/pdf" }),
      );

      const okRes = await h.callHttp(
        getFileHttp,
        authedRequest(
          "/api/agent/file?monthKey=2026-03&storageId=_storage:owned-pdf",
        ),
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toBe("application/pdf");
      expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(bytes);

      const wrongMonth = await h.callHttp(
        getFileHttp,
        authedRequest(
          "/api/agent/file?monthKey=2026-04&storageId=_storage:owned-pdf",
        ),
      );
      expect(wrongMonth.status).toBe(404);

      const wrongUser = await h.callHttp(
        getFileHttp,
        authedRequest(
          "/api/agent/file?monthKey=2026-03&storageId=_storage:other-user-pdf",
        ),
      );
      expect(wrongUser.status).toBe(404);
    });
  });

  describe("POST /api/agent/invoices (1-step upload)", () => {
    test("rejects unknown magic bytes without calling storage.store", async () => {
      const h = createTestHarness();
      const res = await h.callHttp(
        uploadInvoiceHttp,
        authedRequest(
          "/api/agent/invoices?monthKey=2026-03&fileName=fake.pdf",
          {
            method: "POST",
            body: new TextEncoder().encode("not actually a pdf"),
          },
        ),
      );
      expect(res.status).toBe(400);
      expect(h.storedIds).toHaveLength(0);
    });

    test("rejects oversized uploads with 413 without storing", async () => {
      const h = createTestHarness();
      const res = await h.callHttp(
        uploadInvoiceHttp,
        authedRequest(
          "/api/agent/invoices?monthKey=2026-03&fileName=huge.pdf",
          {
            method: "POST",
            headers: { "Content-Length": String(MAX_UPLOAD_BYTES + 1) },
            body: pdfBytes("small-header-claim"),
          },
        ),
      );
      expect(res.status).toBe(413);
      expect(h.storedIds).toHaveLength(0);
    });

    test("stores valid invoice, schedules analysis, and returns 409 on duplicate without storing a second blob", async () => {
      const h = createTestHarness();
      const bytes = pngBytes();

      const first = await h.callHttp(
        uploadInvoiceHttp,
        authedRequest(
          "/api/agent/invoices?monthKey=2026-03&fileName=receipt.png",
          { method: "POST", body: bytes },
        ),
      );
      expect(first.status).toBe(201);
      const firstBody = await first.json();
      expect(firstBody.mimeType).toBe("image/png");
      expect(firstBody.fileHash).toBe(await computeSha256Hex(bytes.buffer));
      expect(h.storedIds).toHaveLength(1);
      expect(h.scheduledCalls).toHaveLength(2);

      // Re-uploading exact same bytes returns 409 BEFORE storage.store
      const dup = await h.callHttp(
        uploadInvoiceHttp,
        authedRequest(
          "/api/agent/invoices?monthKey=2026-03&fileName=receipt-again.png",
          { method: "POST", body: bytes },
        ),
      );
      expect(dup.status).toBe(409);
      const dupBody = await dup.json();
      expect(dupBody.duplicateInvoiceId).toBe(firstBody.invoiceId);
      expect(dupBody.duplicateStorageId).toBe(firstBody.storageId);
      expect(h.storedIds).toHaveLength(1);
      expect(h.deletedStorageIds).toHaveLength(0);
      expect(h.db.table("incomingInvoices")).toHaveLength(1);
    });
  });

  describe("POST /api/agent/statements (1-step upload)", () => {
    test("rejects malformed CSV before storing any blob", async () => {
      const h = createTestHarness();
      const res = await h.callHttp(
        uploadStatementHttp,
        authedRequest(
          "/api/agent/statements?monthKey=2026-03&fileName=bad.csv&fileType=csv",
          {
            method: "POST",
            body: "Wrong,Headers\n1,2\n",
          },
        ),
      );
      expect(res.status).toBe(400);
      expect(h.storedIds).toHaveLength(0);
    });

    test("parses valid Revolut CSV, inserts rows, and returns 409 on duplicate without storing again", async () => {
      const h = createTestHarness();
      const csv = makeCsv([
        makeTx({ id: "csv-1", amount: "-19.99", description: "Hetzner" }),
      ]);

      const first = await h.callHttp(
        uploadStatementHttp,
        authedRequest(
          "/api/agent/statements?monthKey=2026-03&fileName=revolut.csv&fileType=csv",
          { method: "POST", body: csv },
        ),
      );
      expect(first.status).toBe(201);
      const body = await first.json();
      expect(body.transactionCount).toBe(1);
      expect(h.storedIds).toHaveLength(1);
      expect(h.db.table("statementTransactions")).toHaveLength(1);

      const dup = await h.callHttp(
        uploadStatementHttp,
        authedRequest(
          "/api/agent/statements?monthKey=2026-03&fileName=revolut-dup.csv&fileType=csv",
          { method: "POST", body: csv },
        ),
      );
      expect(dup.status).toBe(409);
      expect(h.storedIds).toHaveLength(1);
      expect(h.db.table("statements")).toHaveLength(1);
    });
  });

  describe("POST /api/agent/bindings", () => {
    function harnessWithTransactionsAndInvoices() {
      return createTestHarness({
        statements: [
          {
            _id: "statements:1",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            storageId: "_storage:stmt-1",
            fileName: "rev.csv",
            fileType: "csv",
            uploadedAt: 1,
          },
        ],
        statementTransactions: [
          {
            _id: "statementTransactions:1",
            userId: USER_ID,
            monthKey: "2026-03",
            statementId: "stmt-1",
            transactionId: "tx-1",
            transaction: makeTx({ id: "tx-1" }),
            createdAt: 1,
          },
        ],
        manualTransactions: [
          {
            _id: "manualTransactions:m1",
            userId: USER_ID,
            monthKey: "2026-03",
            name: "Month manual",
            amount: "-15.00",
            currency: "EUR",
            recurring: false,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            _id: "manualTransactions:rec1",
            userId: USER_ID,
            name: "Recurring manual",
            amount: "-20.00",
            currency: "EUR",
            recurring: true,
            createdAt: 2,
            updatedAt: 2,
          },
        ],
        incomingInvoices: [
          {
            _id: "incomingInvoices:1",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-1",
            storageId: "_storage:inv-1",
            fileName: "one.pdf",
            uploadedAt: 1,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
          {
            _id: "incomingInvoices:2",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-2",
            storageId: "_storage:inv-2",
            fileName: "two.pdf",
            uploadedAt: 2,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
          {
            _id: "incomingInvoices:3",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-3",
            storageId: "_storage:inv-3",
            fileName: "three.pdf",
            uploadedAt: 3,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
          {
            _id: "incomingInvoices:other-month",
            userId: USER_ID,
            monthKey: "2026-04",
            invoiceId: "inv-apr",
            storageId: "_storage:inv-apr",
            fileName: "apr.pdf",
            uploadedAt: 4,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
        ],
      });
    }

    test("binds statement, month-manual, and recurring-manual transactions", async () => {
      const h = harnessWithTransactionsAndInvoices();
      const res = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-1" },
              {
                transactionId: "manual_transaction_manualTransactions:m1",
                invoiceStorageId: "_storage:inv-2",
              },
              {
                transactionId: "manual_transaction_manualTransactions:rec1",
                invoiceStorageId: "_storage:inv-3",
              },
            ],
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        boundCount: 3,
        replacedBindings: [],
      });
      expect(h.db.table("transactionInvoiceBindings")).toHaveLength(3);
    });

    test("rejects null, NOT_NEEDED, intra-batch duplicates (400), and cross-month invoice (404)", async () => {
      const h = harnessWithTransactionsAndInvoices();

      const resNull = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [{ transactionId: "tx-1", invoiceStorageId: null }],
          }),
        }),
      );
      expect(resNull.status).toBe(400);

      const resNotNeeded = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "NOT_NEEDED" },
            ],
          }),
        }),
      );
      expect(resNotNeeded.status).toBe(400);

      const resDup = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-1" },
              {
                transactionId: "manual_transaction_manualTransactions:m1",
                invoiceStorageId: "_storage:inv-1",
              },
            ],
          }),
        }),
      );
      expect(resDup.status).toBe(400);

      const resCrossMonth = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-apr" },
            ],
          }),
        }),
      );
      expect(resCrossMonth.status).toBe(404);
    });

    test("returns 409 on conflict without force, and returns replacedBindings with force: true", async () => {
      const h = harnessWithTransactionsAndInvoices();

      const initial = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-1" },
            ],
          }),
        }),
      );
      expect(initial.status).toBe(200);

      // Re-binding same pair is idempotent
      const same = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-1" },
            ],
          }),
        }),
      );
      expect(same.status).toBe(200);

      // Conflicting binding returns 409
      const conflict = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-2" },
            ],
          }),
        }),
      );
      expect(conflict.status).toBe(409);
      const conflictBody = await conflict.json();
      expect(conflictBody.conflicts).toHaveLength(1);
      expect(conflictBody.conflicts[0].reason).toBe("transaction_already_bound");

      // With force: true, overwrites and returns replacedBindings
      const forced = await h.callHttp(
        bindTransactionsHttp,
        authedRequest("/api/agent/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            force: true,
            bindings: [
              { transactionId: "tx-1", invoiceStorageId: "_storage:inv-2" },
            ],
          }),
        }),
      );
      expect(forced.status).toBe(200);
      expect(await forced.json()).toEqual({
        boundCount: 1,
        replacedBindings: [
          { transactionId: "tx-1", invoiceStorageId: "_storage:inv-1" },
        ],
      });
    });
  });

  describe("PATCH /api/agent/invoices/name", () => {
    test("renames invoice in month and rejects empty name or cross-month invoice", async () => {
      const h = createTestHarness({
        incomingInvoices: [
          {
            _id: "incomingInvoices:1",
            userId: USER_ID,
            monthKey: "2026-03",
            invoiceId: "inv-1",
            storageId: "_storage:inv-1",
            fileName: "raw.pdf",
            name: "raw",
            uploadedAt: 1,
            analysis: createEmptyAnalysis(),
            parsing: createEmptyParsing(),
          },
        ],
      });

      const emptyRes = await h.callHttp(
        renameInvoiceHttp,
        authedRequest("/api/agent/invoices/name", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            storageId: "_storage:inv-1",
            name: "   ",
          }),
        }),
      );
      expect(emptyRes.status).toBe(400);

      const wrongMonth = await h.callHttp(
        renameInvoiceHttp,
        authedRequest("/api/agent/invoices/name", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-04",
            storageId: "_storage:inv-1",
            name: "Hetzner March",
          }),
        }),
      );
      expect(wrongMonth.status).toBe(404);

      const ok = await h.callHttp(
        renameInvoiceHttp,
        authedRequest("/api/agent/invoices/name", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthKey: "2026-03",
            storageId: "_storage:inv-1",
            name: "  Hetzner March  ",
          }),
        }),
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        invoiceId: "inv-1",
        storageId: "_storage:inv-1",
        name: "Hetzner March",
      });
    });
  });
});
