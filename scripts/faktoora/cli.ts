import { FaktooraApiError, FaktooraClient } from "./client.ts";

function usage(): string {
  return [
    "Usage: faktoora <command> [args] [--json] [--dev] [--api-url <url>]",
    "",
    "Commands:",
    "  month <YYYY-MM> [--include-text]",
    "  unmatched <YYYY-MM>",
    "  invoice <YYYY-MM> (--invoice-id <id> | --storage-id <id>)",
    "  download <YYYY-MM> <storageId> <destPath> [--overwrite]",
    "  upload-invoice <YYYY-MM> <filePath> [--name <fileName>]",
    "  upload-statement <YYYY-MM> <filePath> [--type pdf|csv] [--name <fileName>]",
    "  bind <YYYY-MM> <txId=storageId>... [--force]",
    "  rename <YYYY-MM> <storageId> <newName> [--invoice-id <id>]",
  ].join("\n");
}

function parseCli(argv: string[]) {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      flags.set("help", true);
    } else if (
      token === "--json" ||
      token === "--dev" ||
      token === "--include-text" ||
      token === "--overwrite" ||
      token === "--force"
    ) {
      flags.set(token.slice(2), true);
    } else if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`Missing value for --${key}`);
      }
      flags.set(key, val);
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function printOutput(data: unknown, asJson: boolean, humanLines?: string[]) {
  if (asJson || !humanLines) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${humanLines.join("\n")}\n`);
}

async function run() {
  const { positionals, flags } = parseCli(process.argv.slice(2));
  const [command, ...rest] = positionals;

  if (!command || flags.get("help")) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const asJson = flags.get("json") === true;
  const client = new FaktooraClient({
    dev: flags.get("dev") === true,
    apiUrl:
      typeof flags.get("api-url") === "string"
        ? (flags.get("api-url") as string)
        : undefined,
  });

  switch (command) {
    case "month": {
      const [monthKey] = rest;
      if (!monthKey) throw new Error("Usage: faktoora month <YYYY-MM>");
      const data = await client.getMonth(monthKey, {
        includeText: flags.get("include-text") === true,
      });
      const s = data.summary;
      const cov = data.statementCoverage;
      printOutput(data, asJson, [
        `Month ${data.monthKey} (${client.baseUrl})`,
        `  Invoices: ${s.uniqueInvoiceCount} unique (${s.duplicateCount} duplicates, ${s.missingVatCount} missing VAT, ${s.analysisErrorCount} analysis errors, ${s.pendingAnalysisCount} pending)`,
        `  Statements: ${cov.statementCount} (${cov.csvStatementCount} CSV, ${cov.pdfStatementCount} PDF; ${cov.transactionCount} txns, ${cov.earliestDate ?? "none"} .. ${cov.latestDate ?? "none"})`,
        `  Unmatched expenses: ${s.unmatchedExpenseCount}`,
      ]);
      return;
    }

    case "unmatched": {
      const [monthKey] = rest;
      if (!monthKey) throw new Error("Usage: faktoora unmatched <YYYY-MM>");
      const data = await client.getUnmatched(monthKey);
      const str = (v: unknown, fallback = "") =>
        typeof v === "string" && v ? v : fallback;
      const lines = [
        `Unmatched expenses for ${data.monthKey}: ${data.unmatchedTransactions.length} (statements: ${data.statementCoverage.statementCount})`,
        ...data.unmatchedTransactions.map(
          (tx) =>
            `  - ${str(tx.id)} | ${str(tx.dateCompleted) || str(tx.dateStarted) || "manual"} | ${str(tx.amount)} ${str(tx.paymentCurrency)} | ${str(tx.description)}`,
        ),
      ];
      printOutput(data, asJson, lines);
      return;
    }

    case "invoice": {
      const [monthKey] = rest;
      const invoiceId =
        typeof flags.get("invoice-id") === "string"
          ? (flags.get("invoice-id") as string)
          : undefined;
      const storageId =
        typeof flags.get("storage-id") === "string"
          ? (flags.get("storage-id") as string)
          : undefined;
      if (!monthKey || (!invoiceId && !storageId)) {
        throw new Error(
          "Usage: faktoora invoice <YYYY-MM> (--invoice-id <id> | --storage-id <id>)",
        );
      }
      const data = await client.getInvoice(monthKey, { invoiceId, storageId });
      printOutput(data, true);
      return;
    }

    case "download": {
      const [monthKey, storageId, destPath] = rest;
      if (!monthKey || !storageId || !destPath) {
        throw new Error(
          "Usage: faktoora download <YYYY-MM> <storageId> <destPath> [--overwrite]",
        );
      }
      const data = await client.downloadFile(monthKey, storageId, destPath, {
        overwrite: flags.get("overwrite") === true,
      });
      printOutput(data, asJson, [
        `Downloaded ${data.bytesWritten} bytes (${data.contentType}) -> ${data.destPath}`,
      ]);
      return;
    }

    case "upload-invoice": {
      const [monthKey, filePath] = rest;
      if (!monthKey || !filePath) {
        throw new Error(
          "Usage: faktoora upload-invoice <YYYY-MM> <filePath> [--name <fileName>]",
        );
      }
      const data = await client.uploadInvoice(monthKey, filePath, {
        fileName:
          typeof flags.get("name") === "string"
            ? (flags.get("name") as string)
            : undefined,
      });
      printOutput(data, asJson, [
        `Uploaded invoice ${data.invoiceId} (storageId=${data.storageId}, mime=${data.mimeType})`,
      ]);
      return;
    }

    case "upload-statement": {
      const [monthKey, filePath] = rest;
      if (!monthKey || !filePath) {
        throw new Error(
          "Usage: faktoora upload-statement <YYYY-MM> <filePath> [--type pdf|csv] [--name <fileName>]",
        );
      }
      const rawType = flags.get("type");
      const fileType =
        rawType === "pdf" || rawType === "csv" ? rawType : undefined;
      const data = await client.uploadStatement(monthKey, filePath, {
        fileType,
        fileName:
          typeof flags.get("name") === "string"
            ? (flags.get("name") as string)
            : undefined,
      });
      printOutput(data, asJson, [
        `Uploaded statement ${data.statementId} (storageId=${data.storageId}, txns=${data.transactionCount})`,
      ]);
      return;
    }

    case "bind": {
      const [monthKey, ...pairArgs] = rest;
      if (!monthKey || pairArgs.length === 0) {
        throw new Error(
          "Usage: faktoora bind <YYYY-MM> <txId=storageId>... [--force]",
        );
      }
      const bindings = pairArgs.map((arg) => {
        const eq = arg.indexOf("=");
        if (eq <= 0 || eq === arg.length - 1) {
          throw new Error(
            `Invalid binding "${arg}"; expected <transactionId>=<invoiceStorageId>`,
          );
        }
        return {
          transactionId: arg.slice(0, eq),
          invoiceStorageId: arg.slice(eq + 1),
        };
      });
      const data = await client.bindTransactions(monthKey, bindings, {
        force: flags.get("force") === true,
      });
      printOutput(data, asJson, [
        `Bound ${data.boundCount} pair(s) (replaced=${data.replacedBindings.length})`,
      ]);
      return;
    }

    case "rename": {
      const [monthKey, storageId, ...nameParts] = rest;
      const name = nameParts.join(" ").trim();
      if (!monthKey || !storageId || !name) {
        throw new Error(
          "Usage: faktoora rename <YYYY-MM> <storageId> <newName> [--invoice-id <id>]",
        );
      }
      const data = await client.renameInvoice(monthKey, {
        storageId,
        invoiceId:
          typeof flags.get("invoice-id") === "string"
            ? (flags.get("invoice-id") as string)
            : undefined,
        name,
      });
      printOutput(data, asJson, [
        `Renamed invoice ${data.invoiceId} -> "${data.name}"`,
      ]);
      return;
    }

    default:
      throw new Error(`Unknown command "${command}". Run with --help.`);
  }
}

run().catch((error) => {
  if (error instanceof FaktooraApiError) {
    process.stderr.write(
      `Error (HTTP ${error.status}): ${error.message}\n${JSON.stringify(error.body, null, 2)}\n`,
    );
  } else {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  process.exit(1);
});
