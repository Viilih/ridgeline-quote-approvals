import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { loadApprovalRules } from "../src/config/approvalRules.js";
import { DEFAULT_ENV, loadEnv } from "../src/config/env.js";
import { loadReportingDb } from "../src/data/reportingDb.js";
import { createStockApiClient } from "../src/clients/stockApiClient.js";

describe("config/approval_rules.json", () => {
  it("loads and validates all policy rules without hardcoded approver/specialist IDs", () => {
    const raw = readFileSync("config/approval_rules.json", "utf-8");
    expect(raw).not.toMatch(/\bS0\d\b/);
    expect(raw).not.toMatch(/\bU0\d\b/);

    const rules = loadApprovalRules("config/approval_rules.json");
    expect(rules.always.require_human_signoff).toBe(true);
    expect(rules.always.final_approver_role).toBe("quote_specialist");
    expect(rules.approval_tiers).toHaveLength(3);
    expect(rules.specialist_review_flags.min_extraction_confidence).toBe(0.85);
    expect(rules.specialist_review_flags.max_stock_age_hours).toBe(24);
    expect(rules.specialist_review_flags.max_reporting_db_age_hours).toBe(36);
    expect(rules.duplicates.window_hours).toBe(24);
  });
});

describe("src/config/env.ts", () => {
  it("provides safe local defaults when env vars are missing or empty", () => {
    const loaded = loadEnv({
      PORT: "",
      STOCK_API_URL: "",
      REPORTING_DB_DIR: "",
      APPROVAL_RULES_PATH: "",
      DRAFT_QUOTES_PATH: "",
      OUTPUT_PATH: "",
      STORE_PATH: "",
      REFERENCE_NOW: "",
    });

    expect(loaded.PORT).toBe(DEFAULT_ENV.PORT);
    expect(loaded.STOCK_API_URL).toBe(DEFAULT_ENV.STOCK_API_URL);
    expect(loaded.REPORTING_DB_DIR).toBe(DEFAULT_ENV.REPORTING_DB_DIR);
    expect(loaded.APPROVAL_RULES_PATH).toBe(DEFAULT_ENV.APPROVAL_RULES_PATH);
    expect(loaded.DRAFT_QUOTES_PATH).toBe(DEFAULT_ENV.DRAFT_QUOTES_PATH);
    expect(loaded.OUTPUT_PATH).toBe(DEFAULT_ENV.OUTPUT_PATH);
    expect(loaded.STORE_PATH).toBe(DEFAULT_ENV.STORE_PATH);
    expect(loaded.REFERENCE_NOW).toBe(DEFAULT_ENV.REFERENCE_NOW);
    expect(loaded.referenceNowDate.toISOString()).toBe(new Date(DEFAULT_ENV.REFERENCE_NOW).toISOString());
  });

  it("respects custom PORT and REFERENCE_NOW overrides", () => {
    const loaded = loadEnv({
      PORT: "4123",
      REFERENCE_NOW: "2026-10-13T10:00:00-05:00",
    });

    expect(loaded.PORT).toBe(4123);
    expect(loaded.REFERENCE_NOW).toBe("2026-10-13T10:00:00-05:00");
  });
});

describe("src/data/reportingDb.ts (read-only)", () => {
  it("loads all CSV tables and marks export fresh when age <= 36h", () => {
    const db = loadReportingDb({
      reportingDbDir: "data/reporting_db",
      referenceNow: new Date("2026-10-12T09:30:00-05:00"),
      maxExportAgeHours: 36,
    });

    expect(db.products.length).toBeGreaterThan(0);
    expect(db.customers.length).toBeGreaterThan(0);
    expect(db.contractPrices.length).toBeGreaterThan(0);
    expect(db.approvers.length).toBeGreaterThan(0);
    expect(db.exportAgeHours).toBeCloseTo(31.5, 5);
    expect(db.isExportStale).toBe(false);
    expect(db.getApproversByRole("quote_specialist").length).toBeGreaterThan(0);
  });

  it("flags export as stale when export age > 36h", () => {
    // exported_at is 2026-10-11T02:00:00-05:00 -> +37h is 2026-10-12T15:00:00-05:00
    const db = loadReportingDb({
      reportingDbDir: "data/reporting_db",
      referenceNow: new Date("2026-10-12T15:00:00-05:00"),
      maxExportAgeHours: 36,
    });

    expect(db.exportAgeHours).toBeCloseTo(37, 5);
    expect(db.isExportStale).toBe(true);
  });
});

describe("src/clients/stockApiClient.ts", () => {
  it("chunks requests into batches of max 50 and merges items + not_found", async () => {
    const partNumbers = Array.from({ length: 65 }, (_, i) => `RL${100000 + i}`);
    const requestedChunkSizes: number[] = [];

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const pns = (url.searchParams.get("part_numbers") ?? "").split(",");
      requestedChunkSizes.push(pns.length);

      return new Response(
        JSON.stringify({
          items: pns.slice(0, -1).map((pn) => ({
            part_number: pn,
            warehouses: { DAL: 10, PHX: 5, ATL: 0 },
            as_of: "2026-10-12T08:00:00-05:00",
          })),
          not_found: [pns[pns.length - 1]],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = createStockApiClient({
      baseUrl: "http://localhost:8080",
      fetchFn: mockFetch,
      sleepFn: async () => {},
    });

    const result = await client.getStockBatch(partNumbers);
    expect(requestedChunkSizes).toEqual([50, 15]);
    expect(Object.keys(result.items)).toHaveLength(63);
    expect(result.notFound).toHaveLength(2);
    expect(result.unavailable).toHaveLength(0);
    expect(result.degraded).toBe(false);
    expect(result.items["RL100000"]?.total_quantity).toBe(15);
  });

  it("retries with backoff on 503 and succeeds when upstream recovers", async () => {
    const delays: number[] = [];
    let attempt = 0;

    const mockFetch = vi.fn(async () => {
      attempt += 1;
      if (attempt <= 2) {
        return new Response(
          JSON.stringify({ error: "service_unavailable", retry_after_seconds: 1 }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              part_number: "RL171482",
              warehouses: { DAL: 10, PHX: 0, ATL: 5 },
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
      maxDelayMs: 2000,
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await client.getStockBatch(["RL171482"]);
    expect(attempt).toBe(3);
    expect(delays).toEqual([1000, 1000]);
    expect(result.degraded).toBe(false);
    expect(result.items["RL171482"]?.total_quantity).toBe(15);
  });

  it("falls back gracefully when 503 retries are exhausted", async () => {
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
      maxDelayMs: 1500,
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await client.getStockBatch(["RL171482", "RL104165"]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([1500, 1500]);
    expect(result.degraded).toBe(true);
    expect(result.unavailable).toEqual(["RL171482", "RL104165"]);
    expect(result.errors).toHaveLength(1);
  });

  it("times out hung requests and falls back gracefully", async () => {
    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("Aborted"));
        });
      });
    }) as unknown as typeof fetch;

    const client = createStockApiClient({
      baseUrl: "http://localhost:8080",
      timeoutMs: 25,
      maxRetries: 1,
      baseDelayMs: 10,
      fetchFn: mockFetch,
      sleepFn: async () => {},
    });

    const result = await client.getStockBatch(["RL171482"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.degraded).toBe(true);
    expect(result.unavailable).toEqual(["RL171482"]);
    expect(result.errors[0]).toContain("timed out");
  });
});
