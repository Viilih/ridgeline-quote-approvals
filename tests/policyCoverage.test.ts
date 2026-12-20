import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createStockApiClient, type StockBatchResult } from "../src/clients/stockApiClient.js";
import { loadApprovalRules } from "../src/config/approvalRules.js";
import { loadReportingDb, type Approver, type ReportingDb } from "../src/data/reportingDb.js";
import { priceDraft } from "../src/domain/pricing.js";
import { routeDrafts } from "../src/domain/routing.js";
import { DraftQuotesFileSchema, type DraftQuote } from "../src/domain/types.js";

const REFERENCE_NOW = "2026-10-12T09:30:00-05:00";
const rules = loadApprovalRules("config/approval_rules.json");
const baseDb = loadReportingDb({
  reportingDbDir: "data/reporting_db",
  referenceNow: new Date(REFERENCE_NOW),
  maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
});
const sampleDrafts = DraftQuotesFileSchema.parse(
  JSON.parse(readFileSync("data/draft_quotes.json", "utf-8")),
).drafts;

function makeFreshStock(partNumbers: string[], asOf = "2026-10-12T08:00:00-05:00"): StockBatchResult {
  const items: Record<
    string,
    { part_number: string; warehouses: Record<string, number>; total_quantity: number; as_of: string }
  > = {};
  for (const pn of partNumbers) {
    items[pn] = {
      part_number: pn,
      warehouses: { DAL: 50, PHX: 25, ATL: 10 },
      total_quantity: 85,
      as_of: asOf,
    };
  }
  return { items, notFound: [], unavailable: [], degraded: false, errors: [] };
}

function makeStandardDraft(overrides: Partial<DraftQuote> = {}): DraftQuote {
  // C1002 is a West standard customer (no contract prices)
  // RL171482 list_price = 8.40
  const draftId = overrides.draft_id ?? "DQ-TEST-1";
  return {
    draft_id: draftId,
    rfq_id: overrides.rfq_id ?? `RFQ-${draftId}`,
    customer_id: "C1002",
    created_at: "2026-10-12T08:00:00-05:00",
    prepared_by: "S01",
    proposed_discount_pct: 10,
    lines: [
      {
        line: 1,
        part_number: "RL171482",
        description: "Deep groove ball bearing 6204-2RS",
        quantity: 10,
        unit: "EA",
        extraction_confidence: 0.99,
      },
    ],
    ...overrides,
  };
}

describe("Approval tiers and boundaries", () => {
  it("routes every approval tier correctly (specialist_only, regional_manager by discount, regional_manager by net total, vp_sales)", () => {
    const specialistOnly = makeStandardDraft({ draft_id: "DQ-T1", proposed_discount_pct: 10 });
    const regionalByDiscountWest = makeStandardDraft({
      draft_id: "DQ-T2",
      customer_id: "C1002", // West -> U01
      proposed_discount_pct: 20,
    });
    const regionalByDiscountEast = makeStandardDraft({
      draft_id: "DQ-T3",
      customer_id: "C1006", // East -> U03
      proposed_discount_pct: 20,
    });
    const regionalByNetTotal = makeStandardDraft({
      draft_id: "DQ-T4",
      customer_id: "C1006", // East -> U03
      proposed_discount_pct: 5,
      lines: [
        {
          line: 1,
          part_number: "RL109071", // list_price = 1254.00 -> 25 * 1254 * 0.95 = 29782.50 >= 25000
          description: "AC motor 10 HP",
          quantity: 25,
          unit: "EA",
          extraction_confidence: 0.99,
        },
      ],
    });
    const vpSales = makeStandardDraft({
      draft_id: "DQ-T5",
      customer_id: "C1002",
      proposed_discount_pct: 30,
    });

    const drafts = [
      specialistOnly,
      regionalByDiscountWest,
      regionalByDiscountEast,
      regionalByNetTotal,
      vpSales,
    ];
    const results = routeDrafts({
      drafts,
      reportingDb: baseDb,
      stockResult: makeFreshStock(["RL171482", "RL109071"]),
      rules,
      referenceNow: REFERENCE_NOW,
    });

    expect(results[0]).toMatchObject({ status: "specialist_only", approver_id: null });
    expect(results[1]).toMatchObject({ status: "approver_required", approver_id: "U01" });
    expect(results[2]).toMatchObject({ status: "approver_required", approver_id: "U03" });
    expect(results[3]).toMatchObject({
      status: "approver_required",
      approver_id: "U03",
      effective_discount_pct: 5,
    });
    expect(results[3]!.net_total!).toBeGreaterThanOrEqual(25000);
    expect(results[4]).toMatchObject({ status: "approver_required", approver_id: "U05" });
  });

  it("enforces exact 15.00% vs 15.01% and 25.00% vs 25.01% effective discount boundaries", () => {
    const at15 = makeStandardDraft({ draft_id: "DQ-1500", proposed_discount_pct: 15 });
    const at1501 = makeStandardDraft({ draft_id: "DQ-1501", proposed_discount_pct: 15.01 });
    const at25 = makeStandardDraft({ draft_id: "DQ-2500", proposed_discount_pct: 25 });
    const at2501 = makeStandardDraft({ draft_id: "DQ-2501", proposed_discount_pct: 25.01 });

    const results = routeDrafts({
      drafts: [at15, at1501, at25, at2501],
      reportingDb: baseDb,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: REFERENCE_NOW,
    });

    expect(results[0]).toMatchObject({
      draft_id: "DQ-1500",
      effective_discount_pct: 15,
      status: "specialist_only",
      approver_id: null,
    });
    expect(results[1]).toMatchObject({
      draft_id: "DQ-1501",
      effective_discount_pct: 15.01,
      status: "approver_required",
      approver_id: "U01",
    });
    expect(results[2]).toMatchObject({
      draft_id: "DQ-2500",
      effective_discount_pct: 25,
      status: "approver_required",
      approver_id: "U01",
    });
    expect(results[3]).toMatchObject({
      draft_id: "DQ-2501",
      effective_discount_pct: 25.01,
      status: "approver_required",
      approver_id: "U05",
    });
  });
});

describe("Contract pricing crossing tiers and expired contracts", () => {
  it("crosses from specialist_only to regional_manager (DQ-24107) and regional_manager to vp_sales (DQ-24103) due to contract prices", () => {
    const dq24107 = sampleDrafts.find((d) => d.draft_id === "DQ-24107")!; // proposed 12% -> effective 15.38%
    const dq24103 = sampleDrafts.find((d) => d.draft_id === "DQ-24103")!; // proposed 22% -> effective 26.22%
    const allPns = [
      ...dq24107.lines.map((l) => l.part_number),
      ...dq24103.lines.map((l) => l.part_number),
    ];

    const results = routeDrafts({
      drafts: [dq24107, dq24103],
      reportingDb: baseDb,
      stockResult: makeFreshStock(allPns),
      rules,
      referenceNow: REFERENCE_NOW,
    });

    expect(results[0]).toMatchObject({
      draft_id: "DQ-24107",
      status: "approver_required",
      effective_discount_pct: 15.38,
      approver_id: "U01",
    });
    expect(results[1]).toMatchObject({
      draft_id: "DQ-24103",
      status: "approver_required",
      effective_discount_pct: 26.22,
      approver_id: "U05",
    });
  });

  it("falls back to list price and flags expired contracts while still using valid contracts", () => {
    const dq24107 = sampleDrafts.find((d) => d.draft_id === "DQ-24107")!;
    const priced = priceDraft({
      draft: dq24107,
      reportingDb: baseDb,
      rules,
      referenceDate: "2026-10-12",
    });

    // Line 1 (C1003 + RL171482) expired on 2025-12-31 -> uses list price 8.40 and flags
    expect(priced.lines[0]?.price_source).toBe("list");
    expect(priced.lines[0]?.base_unit_price).toBe(8.4);
    expect(priced.pricing_flags).toEqual([
      {
        line: 1,
        reason: "Expired contract price (expired 2025-12-31); using list price",
      },
    ]);

    // At least one other line uses a valid active contract price
    expect(priced.lines.some((l) => l.price_source === "contract")).toBe(true);
  });
});

describe("Out-of-office backup approver routing", () => {
  it("routes Central manager U02 to backup U04 while OOO, and back to U02 outside OOO dates", () => {
    const centralDraft = makeStandardDraft({
      draft_id: "DQ-CENTRAL",
      customer_id: "C1004", // Central -> primary U02 (OOO 2026-10-12..2026-10-16) -> backup U04
      proposed_discount_pct: 20,
    });

    const duringOoo = routeDrafts({
      drafts: [centralDraft],
      reportingDb: baseDb,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: "2026-10-12T09:30:00-05:00",
    });
    expect(duringOoo[0]?.approver_id).toBe("U04");

    const afterOoo = routeDrafts({
      drafts: [centralDraft],
      reportingDb: baseDb,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: "2026-10-17T09:30:00-05:00",
    });
    expect(afterOoo[0]?.approver_id).toBe("U02");
  });

  it("follows multi-hop backup chains when both primary and first backup are OOO", () => {
    const patchedApprovers: Approver[] = baseDb.approvers.map((a) =>
      a.approver_id === "U04"
        ? Object.freeze({
            ...a,
            out_of_office_from: "2026-10-10",
            out_of_office_to: "2026-10-15",
          })
        : a,
    );
    const approversById = new Map(patchedApprovers.map((a) => [a.approver_id, a]));
    const multiHopDb: ReportingDb = {
      ...baseDb,
      approvers: patchedApprovers,
      approversById,
      getApproversByRole(role: string, region?: string) {
        return patchedApprovers.filter(
          (a) => a.role === role && (region === undefined || a.region === region || a.region === "ALL"),
        );
      },
    };

    const centralDraft = makeStandardDraft({
      draft_id: "DQ-MULTIHOP",
      customer_id: "C1004", // Central -> U02 (OOO) -> U04 (OOO) -> U05
      proposed_discount_pct: 20,
    });

    const [result] = routeDrafts({
      drafts: [centralDraft],
      reportingDb: multiHopDb,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: REFERENCE_NOW,
    });
    expect(result?.approver_id).toBe("U05");
  });
});

describe("Duplicate draft detection (DQ-24110 and window boundaries)", () => {
  it("marks DQ-24110 as duplicate of DQ-24102 with null pricing/approver and empty flags", () => {
    const dq24102 = sampleDrafts.find((d) => d.draft_id === "DQ-24102")!;
    const dq24110 = sampleDrafts.find((d) => d.draft_id === "DQ-24110")!;

    const results = routeDrafts({
      drafts: [dq24102, dq24110],
      reportingDb: baseDb,
      stockResult: makeFreshStock(dq24102.lines.map((l) => l.part_number)),
      rules,
      referenceNow: REFERENCE_NOW,
    });

    expect(results[1]).toEqual({
      draft_id: "DQ-24110",
      status: "duplicate",
      net_total: null,
      effective_discount_pct: null,
      approver_id: null,
      specialist_review_flags: [],
      duplicate_of: "DQ-24102",
    });
  });

  it("does not mark drafts as duplicate outside the 24h window or when lines differ", () => {
    const first = makeStandardDraft({
      draft_id: "DQ-ORIG",
      rfq_id: "RFQ-DUP-TEST",
      created_at: "2026-10-10T08:00:00-05:00",
    });
    const after24h = makeStandardDraft({
      draft_id: "DQ-LATE",
      rfq_id: "RFQ-DUP-TEST",
      created_at: "2026-10-11T08:01:00-05:00", // 24h01m later
    });
    const diffLines = makeStandardDraft({
      draft_id: "DQ-DIFF",
      rfq_id: "RFQ-DUP-TEST",
      created_at: "2026-10-10T09:00:00-05:00",
      lines: [
        {
          line: 1,
          part_number: "RL171482",
          description: "Deep groove ball bearing 6204-2RS",
          quantity: 99, // different quantity
          unit: "EA",
          extraction_confidence: 0.99,
        },
      ],
    });

    const results = routeDrafts({
      drafts: [first, after24h, diffLines],
      reportingDb: baseDb,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: REFERENCE_NOW,
    });

    expect(results[1]?.status).toBe("specialist_only");
    expect(results[1]?.duplicate_of).toBeNull();
    expect(results[2]?.status).toBe("specialist_only");
    expect(results[2]?.duplicate_of).toBeNull();
  });
});

describe("Stale reporting DB (> 36h)", () => {
  it("is fresh at exactly 36.0h and flags quote-level (line: null) when > 36h", () => {
    // exported_at is 2026-10-11T02:00:00-05:00
    const at36h = "2026-10-12T14:00:00-05:00";
    const at36h01m = "2026-10-12T14:01:00-05:00";

    const dbFresh = loadReportingDb({
      reportingDbDir: "data/reporting_db",
      referenceNow: new Date(at36h),
      maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
    });
    expect(dbFresh.exportAgeHours).toBeCloseTo(36, 5);
    expect(dbFresh.isExportStale).toBe(false);

    const dbStale = loadReportingDb({
      reportingDbDir: "data/reporting_db",
      referenceNow: new Date(at36h01m),
      maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
    });
    expect(dbStale.isExportStale).toBe(true);

    const draft = makeStandardDraft();
    const [freshResult] = routeDrafts({
      drafts: [draft],
      reportingDb: dbFresh,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: at36h,
    });
    expect(freshResult?.specialist_review_flags).toEqual([]);

    const [staleResult] = routeDrafts({
      drafts: [draft],
      reportingDb: dbStale,
      stockResult: makeFreshStock(["RL171482"]),
      rules,
      referenceNow: at36h01m,
    });
    expect(staleResult?.specialist_review_flags).toHaveLength(1);
    expect(staleResult?.specialist_review_flags[0]?.line).toBeNull();
    expect(staleResult?.specialist_review_flags[0]?.reason).toContain("Reporting DB export is stale");
  });
});

describe("Stock API 503 retries and graceful fallback", () => {
  it("retries 503 with exponential backoff and recovers without unavailable flags", async () => {
    const delays: number[] = [];
    let calls = 0;

    const mockFetch = vi.fn(async () => {
      calls += 1;
      if (calls <= 2) {
        return new Response(JSON.stringify({ error: "service_unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              part_number: "RL171482",
              warehouses: { DAL: 20, PHX: 10, ATL: 5 },
              as_of: "2026-10-12T08:00:00-05:00",
            },
          ],
          not_found: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = createStockApiClient({
      baseUrl: "http://localhost:8080",
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    const stockResult = await client.getStockBatch(["RL171482"]);
    expect(calls).toBe(3);
    expect(delays).toEqual([100, 200]); // exponential backoff: 100 * 2^0, 100 * 2^1
    expect(stockResult.degraded).toBe(false);

    const [routed] = routeDrafts({
      drafts: [makeStandardDraft()],
      reportingDb: baseDb,
      stockResult,
      rules,
      referenceNow: REFERENCE_NOW,
    });
    expect(routed?.specialist_review_flags).toEqual([]);
  });

  it("falls back gracefully after exhausted 503 retries and flags lines as Stock unavailable after retries", async () => {
    const delays: number[] = [];
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: "service_unavailable", retry_after_seconds: 2 }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = createStockApiClient({
      baseUrl: "http://localhost:8080",
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    const stockResult = await client.getStockBatch(["RL171482"]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([2000, 2000]);
    expect(stockResult.degraded).toBe(true);
    expect(stockResult.unavailable).toEqual(["RL171482"]);

    const [routed] = routeDrafts({
      drafts: [makeStandardDraft()],
      reportingDb: baseDb,
      stockResult,
      rules,
      referenceNow: REFERENCE_NOW,
    });
    expect(routed?.specialist_review_flags).toEqual([
      { line: 1, reason: "Stock unavailable after retries" },
    ]);
  });
});
