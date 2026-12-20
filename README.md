# Ridgeline Quote Approvals

Configurable quote pricing, specialist review flagging, approval routing, and RBAC-protected approval workflow service for Ridgeline. All business rules live in `config/approval_rules.json`, and the service performs **zero writes to SAP or `reporting_db/`**.

## Repository

https://github.com/Viilih/ridgeline-quote-approvals

## How to Run

Prerequisites: Node.js 20+ and Python 3.9+ (for the local mock Stock API).

```bash
# 1. Install dependencies
npm install

# 2. (Optional) Copy .env.example to .env — safe local defaults work even without .env
cp .env.example .env

# 3. Start the local mock Stock API (read-only, port 8080)
#    Set MOCK_FAILURE_RATE=0 to disable simulated 503 failures during local dev
python data/mock_stock_api.py

# 4. Process draft quotes -> writes outputs/routing_results.json and seeds STORE_PATH
npm run process-drafts

# 5. Start the Express approval API (default http://localhost:3000)
npm run dev

# 6. Run TypeScript typecheck and Vitest test suite
npm run typecheck
npm test
```

Quick API check (requires `X-User-Id` from `data/reporting_db/approvers.csv`, e.g. `S01`, `U01`, `U04`, `U05`):

```bash
curl -i http://localhost:3000/quotes -H "X-User-Id: S01"
curl -i -X POST http://localhost:3000/quotes/DQ-24102/approve -H "X-User-Id: U01"
curl -i http://localhost:3000/quotes/DQ-24102/audit-log -H "X-User-Id: U01"
```

## Approach

- **Pricing (`src/domain/pricing.ts`)**: Uses `decimal.js` (2 decimal places, `ROUND_HALF_UP`) to avoid floating-point drift. Valid customer contract prices (`valid_from <= referenceDate <= valid_to`) override list prices; expired contracts fall back to list price and emit a line-level specialist review flag. `proposed_discount_pct` is applied on top of the selected unit price, and `effective_discount_pct = (1 - net_total / list_total) * 100`.
- **Stock (`src/clients/stockApiClient.ts`)**: Strictly read-only `GET /v1/stock?part_numbers=...` batch client chunking requests to the API's 50-part maximum, flagging out-of-stock parts, 404 not-found parts, stale stock readings (`> 24h`), and degraded/unavailable responses.
- **Routing (`src/domain/routing.ts`)**: Reads all thresholds, tier rules, and role mappings from `config/approval_rules.json` with zero hardcoded rules or user IDs (e.g. no hardcoded `S01`/`U01`). Evaluates tiers from highest escalation down (`vp_sales` > 25% discount, `regional_manager` > 15%–25% or net total >= $25,000, `specialist_only` otherwise) and resolves out-of-office approvers through `backup_approver_id` chains in `reporting_db/approvers.csv`.
- **Configuration (`config/approval_rules.json`, `src/config/env.ts`)**: Policy rules are validated with Zod (`src/config/approvalRules.ts`). Environment variables mirror `.env.example` with safe local defaults (`PORT=3000`, `REFERENCE_NOW=2026-10-12T09:30:00-05:00`) so tests and CLI work out of the box without `.env`.
- **Read-only Reporting DB & Local Store (`src/data/reportingDb.ts`, `src/store/quoteStore.ts`)**: `reporting_db/` CSVs and `export_metadata.json` are loaded strictly read-only, with export staleness checked against `exported_at` (`> 36h` raises a quote-level `line: null` flag). Workflow state and an append-only audit log (`actor`, `role`, `action`, `timestamp`, `statusBefore`, `statusAfter`) live in a separate local JSON store (`STORE_PATH`) read fresh from disk on every API request and seeded by `src/cli/processDrafts.ts`.
- **Stubs (`src/api/app.ts`)**: `PATCH /quotes/:id` is implemented as an RBAC-protected `501 Not Implemented` stub (returning `501` for valid authenticated users such as `S01`, `401` if missing `X-User-Id`, `403` if unknown), reserving the endpoint for future human-approved quote edits with before/after field auditing.

## Reliability

- **503 Retries with Backoff & Timeouts**: Each batch Stock API request uses an `AbortController` timeout and retries `503 Service Unavailable` (and transient network/timeout errors) using exponential backoff that respects `retry_after_seconds` / `Retry-After` headers up to `maxDelayMs`.
- **Graceful Unavailable Fallback**: When retries are exhausted for a batch chunk, the client never crashes the pipeline—it preserves any successful chunks, marks failed part numbers as `unavailable` (`degraded: true`), and routing flags each affected line with `"Stock unavailable after retries"` for specialist confirmation.
- **Duplicate Protection**: Drafts sharing the same `rfq_id` and canonical line set within the configured 24-hour window (e.g. `DQ-24110` duplicating `DQ-24102`) are marked `status: "duplicate"` with `duplicate_of` set, `net_total`/`effective_discount_pct`/`approver_id` set to `null`, `specialist_review_flags: []`, and `409 Conflict` on any state-transition attempt.
- **RBAC Enforcement**: Every `/quotes` route validates `X-User-Id` against `reporting_db/approvers.csv` (`401` if missing, `403` if unknown or unauthorized for the action). Specialists (`quote_specialist`) can review quotes and approve/reject `specialist_only` quotes; routed approvers can approve or reject `approver_required` quotes directly without blocking on a prior `/review` call.

## Production

```mermaid
flowchart LR
    SAP["SAP ERP (System of Record)"] -->|"Nightly Read-Only Export"| RDB["reporting_db/ (Read-Only)"]
    StockAPI["Ridgeline Stock API (Read-Only GET)"] -->|"Batched Stock Lookup"| App["Quote Approvals Service (Express + Worker)"]
    RDB -->|"Read-Only CSV / Replica"| App
    Rules["Externalized approval_rules.json"] -->|"Schema-Validated Config"| App
    Drafts["Extraction Service (Draft Quotes)"] -->|"Ingest Drafts"| App
    App -->|"Read/Write Quotes + Append-Only Audit"| PG["App Database (PostgreSQL)"]
    Users["Specialists & Approvers (SSO / OIDC)"] -->|"HTTPS API"| App
```

*(Zero write paths exist from the Quote Approvals Service to SAP or `reporting_db/`.)*

- **Deployment**: Containerize the Express API and draft-ingestion worker (e.g. ECS/Cloud Run/Kubernetes), replace the local JSON store with PostgreSQL (transactional state transitions + append-only `audit_log` table), and replace the `X-User-Id` header with corporate SSO/OIDC JWT verification mapped to `approver_id`.
- **Monitoring**: Track **draft-to-approval time** (p50/p95/p99 by tier and region against SLA), Stock API `503`/timeout/degraded fallback rates, stale `reporting_db/` export age (`> 36h` pager alert), specialist review flag volume by reason, and `401`/`403`/`409` API error rates.
- **Updating Rules Without Deploy**: Host `approval_rules.json` in a versioned configuration store (e.g. S3/GCS or AppConfig/Parameter Store), validate every change against `ApprovalRulesSchema` (Zod) in CI before publishing, and reload on TTL/webhook/SIGHUP with automatic rollback to last-known-good config on validation failure.
- **2-Week Plan**:
  - **Week 1**: Provision PostgreSQL schema + migrations (quotes, lines, append-only audit log), wire OIDC/SSO authentication, externalize `approval_rules.json` with hot-reload, and implement `PATCH /quotes/:id` with mandatory before/after field audit records.
  - **Week 2**: Add Slack/email notifications for pending approvals and OOO escalations, instrument dashboards/alerts (including draft-to-approval time and stale-export alerts), run shadow-mode validation against live nightly `reporting_db/` exports, and cut over to production.
