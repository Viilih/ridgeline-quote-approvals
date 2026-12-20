import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createStockApiClient, type StockBatchResult } from "../src/clients/stockApiClient.js";
import { loadApprovalRules } from "../src/config/approvalRules.js";
import { loadEnv } from "../src/config/env.js";
import { loadReportingDb } from "../src/data/reportingDb.js";
import { processDrafts } from "../src/cli/processDrafts.js";
import { priceDraft } from "../src/domain/pricing.js";
import { routeDrafts } from "../src/domain/routing.js";
import { DraftQuotesFileSchema, type DraftQuote } from "../src/domain/types.js";

const REFERENCE_NOW = "2026-10-12T09:30:00-05:00";
const rules = loadApprovalRules("config/approval_rules.json");
const reportingDb = loadReportingDb({
  reportingDbDir: "data/reporting_db",
  referenceNow: new Date(REFERENCE_NOW),
  maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
});
const sampleDrafts = DraftQuotesFileSchema.parse(
  JSON.parse(readFileSync("data/draft_quotes.json", "utf-8")),
).drafts;

const stockFixture = JSON.parse(readFileSync("data/stock_fixture.json", "utf-8")) as Record<
  string,
  { part_number: string; warehouses: Record<string, number>; as_of: string }
>;

function makeFixtureStockResult(partNumbers: string[]): StockBatchResult {
  const items: StockBatchResult["items"] = {};
  const notFound: string[] = [];
  for (const pn of partNumbers) {
    const raw = stockFixture[pn];
    if (!raw) {
      notFound.push(pn);
    } else {
      const total = Object.values(raw.warehouses).reduce((s, q) => s + q, 0);
      (items as Record<string, StockBatchResult["items"][string]>)[pn] = {
        part_number: raw.part_number,
        warehouses: raw.warehouses,
        total_quantity: total,
        as_of: raw.as_of,
      };
    }
  }
  return { items, notFound, unavailable: [], degraded: false, errors: [] };
}

describe("src/domain/pricing.ts", () => {
  it("applies valid contract prices over list prices and flags expired contracts", () => {
    const dq24107 = sampleDrafts.find((d) => d.draft_id === "DQ-24107")!;
    const priced = priceDraft({
      draft: dq24107,
      reportingDb,
      rules,
      referenceDate: "2026-10-12",
    });

    // Line 1 has an expired contract (2025-12-31) -> falls back to list price and flags
    expect(priced.lines[0]?.price_source).toBe("list");
    expect(priced.lines[0]?.expired_contract_valid_to).toBe("2025-12-31");
    expect(priced.pricing_flags).toEqual([
      {
        line: 1,
        reason: "Expired contract price (expired 2025-12-31); using list price",
      },
    ]);

    // Valid contract prices on other lines push effective discount above proposed 12%
    expect(priced.net_total).toBe(456.54);
    expect(priced.effective_discount_pct).toBe(15.38);
  });

  it("computes effective discount = 1 - (net / list) with 2 decimal precision", () => {
    const dq24103 = sampleDrafts.find((d) => d.draft_id === "DQ-24103")!;
    const priced = priceDraft({
      draft: dq24103,
      reportingDb,
      rules,
      referenceDate: "2026-10-12",
    });

    expect(priced.net_total).toBe(728.8);
    expect(priced.effective_discount_pct).toBe(26.22);
  });
});

describe("src/domain/routing.ts", () => {
  it("routes all 10 sample drafts accurately including OOO backup, tiers, flags, and duplicates", () => {
    const allPns = Array.from(
      new Set(sampleDrafts.flatMap((d) => d.lines.map((l) => l.part_number))),
    );
    const stockResult = makeFixtureStockResult(allPns);

    const results = routeDrafts({
      drafts: sampleDrafts,
      reportingDb,
      stockResult,
      rules,
      referenceNow: REFERENCE_NOW,
    });

    expect(results).toHaveLength(10);
    expect(results.map((r) => r.draft_id)).toEqual(sampleDrafts.map((d) => d.draft_id));

    const byId = new Map(results.map((r) => [r.draft_id, r]));

    // Specialist only
    expect(byId.get("DQ-24101")).toEqual({
      draft_id: "DQ-24101",
      status: "specialist_only",
      net_total: 435.23,
      effective_discount_pct: 8,
      approver_id: null,
      specialist_review_flags: [],
      duplicate_of: null,
    });

    // Regional manager West (U01)
    expect(byId.get("DQ-24102")?.approver_id).toBe("U01");
    expect(byId.get("DQ-24102")?.status).toBe("approver_required");

    // Effective discount > 25% -> VP of Sales (U05) + 404 flag on line 3
    expect(byId.get("DQ-24103")?.approver_id).toBe("U05");
    expect(byId.get("DQ-24103")?.specialist_review_flags).toEqual([
      { line: 3, reason: "Part not found in stock API (404)" },
    ]);

    // Stale stock > 24h on line 1 + VP of Sales (U05)
    expect(byId.get("DQ-24104")?.approver_id).toBe("U05");
    expect(byId.get("DQ-24104")?.specialist_review_flags[0]?.line).toBe(1);
    expect(byId.get("DQ-24104")?.specialist_review_flags[0]?.reason).toContain("Stale stock reading");

    // Low extraction confidence < 0.85 on line 3
    expect(byId.get("DQ-24105")?.status).toBe("specialist_only");
    expect(byId.get("DQ-24105")?.specialist_review_flags[0]?.line).toBe(3);
    expect(byId.get("DQ-24105")?.specialist_review_flags[0]?.reason).toContain(
      "Low extraction confidence",
    );

    // Net total >= $25,000 in Central -> U02 is OOO -> routed to backup U04
    expect(byId.get("DQ-24106")?.status).toBe("approver_required");
    expect(byId.get("DQ-24106")?.approver_id).toBe("U04");

    // Out of stock in all warehouses on line 1
    expect(byId.get("DQ-24108")?.status).toBe("specialist_only");
    expect(byId.get("DQ-24108")?.specialist_review_flags).toEqual([
      { line: 1, reason: "Part out of stock in all warehouses" },
    ]);

    // Duplicate of DQ-24102: null pricing/approver and empty flags
    expect(byId.get("DQ-24110")).toEqual({
      draft_id: "DQ-24110",
      status: "duplicate",
      net_total: null,
      effective_discount_pct: null,
      approver_id: null,
      specialist_review_flags: [],
      duplicate_of: "DQ-24102",
    });
  });

  it("flags stale reporting DB (> 36h) at quote level (line: null) and stock unavailable after retries", () => {
    const staleNow = "2026-10-12T15:00:00-05:00"; // 37h after 2026-10-11T02:00:00-05:00
    const staleDb = loadReportingDb({
      reportingDbDir: "data/reporting_db",
      referenceNow: new Date(staleNow),
      maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
    });

    const draft: DraftQuote = sampleDrafts[0]!;
    const unavailableStock: StockBatchResult = {
      items: {},
      notFound: [],
      unavailable: draft.lines.map((l) => l.part_number),
      degraded: true,
      errors: ["Stock API returned 503 Service Unavailable"],
    };

    const [result] = routeDrafts({
      drafts: [draft],
      reportingDb: staleDb,
      stockResult: unavailableStock,
      rules,
      referenceNow: staleNow,
    });

    expect(result?.specialist_review_flags[0]?.line).toBeNull();
    expect(result?.specialist_review_flags[0]?.reason).toContain("Reporting DB export is stale");
    expect(result?.specialist_review_flags.slice(1)).toEqual([
      { line: 1, reason: "Stock unavailable after retries" },
      { line: 2, reason: "Stock unavailable after retries" },
      { line: 3, reason: "Stock unavailable after retries" },
    ]);
  });
});

describe("src/cli/processDrafts.ts", () => {
  it("writes a JSON array of 10 objects with only the required snake_case keys", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ridgeline-cli-"));
    const outFile = join(tempDir, "routing_results.json");

    try {
      const mockFetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const pns = (url.searchParams.get("part_numbers") ?? "").split(",").filter(Boolean);
        return new Response(
          JSON.stringify({
            items: pns.filter((p) => p in stockFixture).map((p) => stockFixture[p]),
            not_found: pns.filter((p) => !(p in stockFixture)),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const stockClient = createStockApiClient({
        baseUrl: "http://localhost:8080",
        fetchFn: mockFetch,
        sleepFn: async () => {},
      });

      const appEnv = loadEnv({ REFERENCE_NOW });
      const storeFile = join(tempDir, "store.json");
      await processDrafts({ env: appEnv, stockClient, outputPath: outFile, storePath: storeFile });

      const written = JSON.parse(readFileSync(outFile, "utf-8")) as Record<string, unknown>[];
      expect(Array.isArray(written)).toBe(true);
      expect(written).toHaveLength(10);

      const expectedKeys = [
        "approver_id",
        "draft_id",
        "duplicate_of",
        "effective_discount_pct",
        "net_total",
        "specialist_review_flags",
        "status",
      ];

      for (const item of written) {
        expect(Object.keys(item).sort()).toEqual(expectedKeys);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
