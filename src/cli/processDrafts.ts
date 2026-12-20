import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStockApiClient, type StockApiClient } from "../clients/stockApiClient.js";
import { loadApprovalRules } from "../config/approvalRules.js";
import { loadEnv, type AppEnv } from "../config/env.js";
import { loadReportingDb } from "../data/reportingDb.js";
import { routeDrafts } from "../domain/routing.js";
import { DraftQuotesFileSchema, type RoutingResult } from "../domain/types.js";
import { createQuoteStore } from "../store/quoteStore.js";

export interface ProcessDraftsOptions {
  env?: AppEnv;
  stockClient?: StockApiClient;
  outputPath?: string;
  storePath?: string;
}

export async function processDrafts(options: ProcessDraftsOptions = {}): Promise<RoutingResult[]> {
  const appEnv = options.env ?? loadEnv();
  const rules = loadApprovalRules(appEnv.APPROVAL_RULES_PATH);

  const reportingDb = loadReportingDb({
    reportingDbDir: appEnv.REPORTING_DB_DIR,
    referenceNow: appEnv.referenceNowDate,
    maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
  });

  const rawDrafts = readFileSync(appEnv.DRAFT_QUOTES_PATH, "utf-8");
  const { drafts } = DraftQuotesFileSchema.parse(JSON.parse(rawDrafts));

  const allPartNumbers = Array.from(
    new Set(drafts.flatMap((draft) => draft.lines.map((line) => line.part_number))),
  );

  const stockClient =
    options.stockClient ??
    createStockApiClient({
      baseUrl: appEnv.STOCK_API_URL,
    });

  const stockResult = await stockClient.getStockBatch(allPartNumbers);

  const results = routeDrafts({
    drafts,
    reportingDb,
    stockResult,
    rules,
    referenceNow: appEnv.REFERENCE_NOW,
  });

  const outPath = options.outputPath ?? appEnv.OUTPUT_PATH;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`, "utf-8");

  const storePath = options.storePath ?? appEnv.STORE_PATH;
  const store = createQuoteStore(storePath);
  store.seed(
    drafts.map((draft, index) => ({
      draft,
      routing: results[index]!,
    })),
    appEnv.REFERENCE_NOW,
  );

  return results;
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  processDrafts()
    .then((results) => {
      const appEnv = loadEnv();
      console.log(`Processed ${results.length} draft(s) -> ${appEnv.OUTPUT_PATH}`);
    })
    .catch((err) => {
      console.error("Failed to process drafts:", err);
      process.exitCode = 1;
    });
}
