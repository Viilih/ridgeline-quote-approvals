import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/api/app.js";
import { createStockApiClient } from "../src/clients/stockApiClient.js";
import { processDrafts } from "../src/cli/processDrafts.js";
import { loadEnv } from "../src/config/env.js";
import { createQuoteStore } from "../src/store/quoteStore.js";

const REFERENCE_NOW = "2026-10-12T09:30:00-05:00";
const stockFixture = JSON.parse(readFileSync("data/stock_fixture.json", "utf-8")) as Record<
  string,
  { part_number: string; warehouses: Record<string, number>; as_of: string }
>;

function createFixtureStockClient() {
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

  return createStockApiClient({
    baseUrl: "http://localhost:8080",
    fetchFn: mockFetch,
    sleepFn: async () => {},
  });
}

describe("Express API + JSON Store + RBAC", () => {
  let tempDir: string;
  let storePath: string;
  let outputPath: string;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ridgeline-api-"));
    storePath = join(tempDir, "store.json");
    outputPath = join(tempDir, "routing_results.json");

    const appEnv = loadEnv({ REFERENCE_NOW, STORE_PATH: storePath, OUTPUT_PATH: outputPath });
    await processDrafts({
      env: appEnv,
      stockClient: createFixtureStockClient(),
      outputPath,
      storePath,
    });

    app = createApp({
      env: appEnv,
      store: createQuoteStore(storePath),
      nowFn: () => "2026-10-12T10:00:00-05:00",
    });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("enforces X-User-Id RBAC (401 if missing, 403 if unknown user)", async () => {
    const missingRes = await request(app).get("/quotes");
    expect(missingRes.status).toBe(401);

    const unknownRes = await request(app).get("/quotes").set("X-User-Id", "NOPE99");
    expect(unknownRes.status).toBe(403);

    const okRes = await request(app).get("/quotes").set("X-User-Id", "S01");
    expect(okRes.status).toBe(200);
    expect(okRes.body).toHaveLength(10);
  });

  it("reads fresh from disk on every API request", async () => {
    const before = await request(app).get("/quotes/DQ-24101").set("X-User-Id", "S01");
    expect(before.status).toBe(200);
    expect(before.body.status).toBe("specialist_only");

    // Mutate the store file out-of-band on disk
    const externalStore = createQuoteStore(storePath);
    externalStore.transitionQuote("DQ-24101", "reviewed", {
      actor: "S02",
      role: "quote_specialist",
      action: "review",
      timestamp: "2026-10-12T09:45:00-05:00",
    });

    const after = await request(app).get("/quotes/DQ-24101").set("X-User-Id", "S01");
    expect(after.status).toBe(200);
    expect(after.body.status).toBe("reviewed");
    expect(after.body.audit_log).toHaveLength(2);
  });

  it("allows specialist S01 to review and approve specialist_only quotes with append-only audit log", async () => {
    // Manager cannot review or approve a specialist_only quote
    const wrongReviewer = await request(app)
      .post("/quotes/DQ-24101/review")
      .set("X-User-Id", "U01");
    expect(wrongReviewer.status).toBe(403);

    const wrongApprover = await request(app)
      .post("/quotes/DQ-24101/approve")
      .set("X-User-Id", "U01");
    expect(wrongApprover.status).toBe(403);

    // Specialist S01 reviews then approves
    const reviewRes = await request(app)
      .post("/quotes/DQ-24101/review")
      .set("X-User-Id", "S01")
      .send({ note: "Verified lines" });
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.body.status).toBe("reviewed");

    const approveRes = await request(app)
      .post("/quotes/DQ-24101/approve")
      .set("X-User-Id", "S01");
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe("approved");

    const auditRes = await request(app)
      .get("/quotes/DQ-24101/audit-log")
      .set("X-User-Id", "S01");
    expect(auditRes.status).toBe(200);
    expect(auditRes.body).toEqual([
      {
        actor: "system",
        role: "system",
        action: "seeded",
        timestamp: REFERENCE_NOW,
        statusBefore: null,
        statusAfter: "specialist_only",
      },
      {
        actor: "S01",
        role: "quote_specialist",
        action: "review",
        timestamp: "2026-10-12T10:00:00-05:00",
        statusBefore: "specialist_only",
        statusAfter: "reviewed",
        note: "Verified lines",
      },
      {
        actor: "S01",
        role: "quote_specialist",
        action: "approve",
        timestamp: "2026-10-12T10:00:00-05:00",
        statusBefore: "reviewed",
        statusAfter: "approved",
      },
    ]);
  });

  it("allows routed approvers to approve or reject approver_required quotes directly without prior review", async () => {
    // DQ-24106 is routed to U04 (backup for OOO U02)
    const wrongUser = await request(app)
      .post("/quotes/DQ-24106/approve")
      .set("X-User-Id", "U01");
    expect(wrongUser.status).toBe(403);

    const specialistBlocked = await request(app)
      .post("/quotes/DQ-24106/approve")
      .set("X-User-Id", "S01");
    expect(specialistBlocked.status).toBe(403);

    // Direct approve by routed approver U04 without prior /review
    const approveRes = await request(app)
      .post("/quotes/DQ-24106/approve")
      .set("X-User-Id", "U04");
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe("approved");
    expect(approveRes.body.audit_log[1]).toEqual({
      actor: "U04",
      role: "sales_operations_director",
      action: "approve",
      timestamp: "2026-10-12T10:00:00-05:00",
      statusBefore: "approver_required",
      statusAfter: "approved",
    });

    // Direct reject by routed approver U05 on DQ-24103 without prior /review
    const rejectRes = await request(app)
      .post("/quotes/DQ-24103/reject")
      .set("X-User-Id", "U05")
      .send({ note: "Discount too high" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.status).toBe("rejected");
    expect(rejectRes.body.audit_log[1]).toEqual({
      actor: "U05",
      role: "vp_sales",
      action: "reject",
      timestamp: "2026-10-12T10:00:00-05:00",
      statusBefore: "approver_required",
      statusAfter: "rejected",
      note: "Discount too high",
    });
  });

  it("returns 501 stub on PATCH /quotes/:id for valid user S01 and enforces RBAC", async () => {
    const missingRes = await request(app).patch("/quotes/DQ-24101").send({});
    expect(missingRes.status).toBe(401);

    const unknownRes = await request(app)
      .patch("/quotes/DQ-24101")
      .set("X-User-Id", "BAD_USER")
      .send({});
    expect(unknownRes.status).toBe(403);

    const validRes = await request(app)
      .patch("/quotes/DQ-24101")
      .set("X-User-Id", "S01")
      .send({ proposed_discount_pct: 5 });
    expect(validRes.status).toBe(501);
  });

  it("blocks state transitions on duplicate quotes with 409", async () => {
    const res = await request(app)
      .post("/quotes/DQ-24110/approve")
      .set("X-User-Id", "S01");
    expect(res.status).toBe(409);
  });
});
