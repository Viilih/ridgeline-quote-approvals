import type { StockBatchResult } from "../clients/stockApiClient.js";
import type { ApprovalRules, ApprovalTierRule } from "../config/approvalRules.js";
import type { Approver, ReportingDb } from "../data/reportingDb.js";
import { extractIsoDate, priceDraft } from "./pricing.js";
import type { DraftLine, DraftQuote, RoutingResult, SpecialistReviewFlag } from "./types.js";

const MS_PER_HOUR = 1000 * 60 * 60;

export interface RouteDraftsOptions {
  drafts: readonly DraftQuote[];
  reportingDb: ReportingDb;
  stockResult: StockBatchResult;
  rules: ApprovalRules;
  referenceNow: string | Date;
}

function canonicalLinesSignature(lines: readonly DraftLine[]): string {
  const normalized = lines
    .map((line) => ({
      part_number: line.part_number.trim(),
      quantity: line.quantity,
      unit: line.unit.trim(),
    }))
    .sort((a, b) => {
      if (a.part_number !== b.part_number) {
        return a.part_number.localeCompare(b.part_number);
      }
      if (a.unit !== b.unit) {
        return a.unit.localeCompare(b.unit);
      }
      return a.quantity - b.quantity;
    });
  return JSON.stringify(normalized);
}

function findDuplicateOf(
  draft: DraftQuote,
  seenDrafts: readonly { draft: DraftQuote; linesSig: string; createdAtMs: number }[],
  rules: ApprovalRules,
): string | null {
  if (!rules.duplicates.prevent_duplicate_approval_request) {
    return null;
  }

  const draftCreatedAtMs = Date.parse(draft.created_at);
  const windowMs = rules.duplicates.window_hours * MS_PER_HOUR;
  const draftLinesSig = canonicalLinesSignature(draft.lines);

  for (const prior of seenDrafts) {
    const matchesRfq = !rules.duplicates.match_fields.includes("rfq_id") || prior.draft.rfq_id === draft.rfq_id;
    const matchesLines =
      !rules.duplicates.match_fields.includes("lines") || prior.linesSig === draftLinesSig;

    if (!matchesRfq || !matchesLines) {
      continue;
    }

    const deltaMs = draftCreatedAtMs - prior.createdAtMs;
    if (deltaMs >= 0 && deltaMs <= windowMs) {
      return prior.draft.draft_id;
    }
  }

  return null;
}

function isOutOfOffice(approver: Approver, referenceDate: string): boolean {
  if (!approver.out_of_office_from || !approver.out_of_office_to) {
    return false;
  }
  return approver.out_of_office_from <= referenceDate && referenceDate <= approver.out_of_office_to;
}

function resolveAvailableApprover(
  primary: Approver,
  reportingDb: ReportingDb,
  rules: ApprovalRules,
  referenceDate: string,
): Approver {
  if (!rules.routing.use_backup_when_out_of_office) {
    return primary;
  }

  let current: Approver = primary;
  const visited = new Set<string>([current.approver_id]);

  for (let hop = 0; hop < rules.routing.max_backup_hops; hop++) {
    if (!isOutOfOffice(current, referenceDate)) {
      return current;
    }
    if (!current.backup_approver_id || visited.has(current.backup_approver_id)) {
      break;
    }
    const backup = reportingDb.approversById.get(current.backup_approver_id);
    if (!backup) {
      break;
    }
    visited.add(backup.approver_id);
    current = backup;
  }

  return current;
}

function matchesApprovalTier(
  tier: ApprovalTierRule,
  effectiveDiscountPct: number,
  netTotal: number,
): boolean {
  if (!tier.requires_manager_approval) {
    const discountOk =
      tier.max_effective_discount_pct === undefined ||
      effectiveDiscountPct <= tier.max_effective_discount_pct;
    const totalOk =
      tier.max_net_total_exclusive === undefined || netTotal < tier.max_net_total_exclusive;
    return discountOk && totalOk;
  }

  const hasDiscountRule =
    tier.min_effective_discount_pct_exclusive !== undefined ||
    tier.max_effective_discount_pct !== undefined;
  const discountMatches =
    hasDiscountRule &&
    (tier.min_effective_discount_pct_exclusive === undefined ||
      effectiveDiscountPct > tier.min_effective_discount_pct_exclusive) &&
    (tier.max_effective_discount_pct === undefined ||
      effectiveDiscountPct <= tier.max_effective_discount_pct);

  const hasTotalRule = tier.min_net_total_inclusive !== undefined;
  const totalMatches = hasTotalRule && netTotal >= tier.min_net_total_inclusive!;

  return discountMatches || totalMatches;
}

function selectApprovalTier(
  rules: ApprovalRules,
  effectiveDiscountPct: number,
  netTotal: number,
): ApprovalTierRule {
  // Evaluate from highest escalation tier down to lowest
  for (let i = rules.approval_tiers.length - 1; i >= 0; i--) {
    const tier = rules.approval_tiers[i];
    if (tier && matchesApprovalTier(tier, effectiveDiscountPct, netTotal)) {
      return tier;
    }
  }
  // Fallback to highest tier if configuration has a gap
  const fallback = rules.approval_tiers[rules.approval_tiers.length - 1];
  if (!fallback) {
    throw new Error("approval_tiers must contain at least one tier");
  }
  return fallback;
}

function collectSpecialistReviewFlags(
  draft: DraftQuote,
  pricingFlags: readonly SpecialistReviewFlag[],
  reportingDb: ReportingDb,
  stockResult: StockBatchResult,
  rules: ApprovalRules,
  referenceNowDate: Date,
): SpecialistReviewFlag[] {
  const flags: SpecialistReviewFlag[] = [];
  const flagRules = rules.specialist_review_flags;

  // Quote-level: stale reporting DB export (> 36h)
  if (reportingDb.isExportStale) {
    flags.push({
      line: null,
      reason: `Reporting DB export is stale (${reportingDb.exportAgeHours.toFixed(1)}h > ${flagRules.max_reporting_db_age_hours}h)`,
    });
  }

  // Line-level pricing flags (e.g., expired contract price)
  for (const pricingFlag of pricingFlags) {
    flags.push({ line: pricingFlag.line, reason: pricingFlag.reason });
  }

  const unavailableSet = new Set(stockResult.unavailable);
  const notFoundSet = new Set(stockResult.notFound);

  for (const line of draft.lines) {
    // Low extraction confidence
    if (line.extraction_confidence < flagRules.min_extraction_confidence) {
      flags.push({
        line: line.line,
        reason: `Low extraction confidence (${line.extraction_confidence} < ${flagRules.min_extraction_confidence})`,
      });
    }

    // Stock checks
    if (unavailableSet.has(line.part_number)) {
      if (flagRules.flag_stock_api_unavailable) {
        flags.push({
          line: line.line,
          reason: "Stock unavailable after retries",
        });
      }
      continue;
    }

    if (notFoundSet.has(line.part_number)) {
      if (flagRules.flag_part_not_found_in_stock_api) {
        flags.push({
          line: line.line,
          reason: "Part not found in stock API (404)",
        });
      }
      continue;
    }

    const stockItem = stockResult.items[line.part_number];
    if (!stockItem) {
      if (flagRules.flag_stock_api_unavailable) {
        flags.push({
          line: line.line,
          reason: "Stock unavailable after retries",
        });
      }
      continue;
    }

    if (flagRules.flag_out_of_stock_all_warehouses && stockItem.total_quantity <= 0) {
      flags.push({
        line: line.line,
        reason: "Part out of stock in all warehouses",
      });
    }

    const stockAgeHours =
      (referenceNowDate.getTime() - Date.parse(stockItem.as_of)) / MS_PER_HOUR;
    if (stockAgeHours > flagRules.max_stock_age_hours) {
      flags.push({
        line: line.line,
        reason: `Stale stock reading (${stockAgeHours.toFixed(1)}h > ${flagRules.max_stock_age_hours}h)`,
      });
    }
  }

  return flags;
}

/**
 * Evaluates and routes a sequence of draft quotes in exact input order using
 * configurable approval rules, read-only reporting DB data, and stock API results.
 */
export function routeDrafts(options: RouteDraftsOptions): RoutingResult[] {
  const { drafts, reportingDb, stockResult, rules, referenceNow } = options;
  const referenceNowDate =
    typeof referenceNow === "string" ? new Date(referenceNow) : referenceNow;
  const referenceDate = extractIsoDate(referenceNow);

  const seenNonDuplicates: { draft: DraftQuote; linesSig: string; createdAtMs: number }[] = [];
  const results: RoutingResult[] = [];

  for (const draft of drafts) {
    const duplicateOf = findDuplicateOf(draft, seenNonDuplicates, rules);
    if (duplicateOf !== null) {
      results.push({
        draft_id: draft.draft_id,
        status: "duplicate",
        net_total: null,
        effective_discount_pct: null,
        approver_id: null,
        specialist_review_flags: [],
        duplicate_of: duplicateOf,
      });
      continue;
    }

    seenNonDuplicates.push({
      draft,
      linesSig: canonicalLinesSignature(draft.lines),
      createdAtMs: Date.parse(draft.created_at),
    });

    const customer = reportingDb.customersById.get(draft.customer_id);
    if (!customer) {
      throw new Error(
        `Customer ${draft.customer_id} on draft ${draft.draft_id} not found in reporting_db/customers.csv`,
      );
    }

    const priced = priceDraft({
      draft,
      reportingDb,
      rules,
      referenceDate,
    });

    const specialistReviewFlags = collectSpecialistReviewFlags(
      draft,
      priced.pricing_flags,
      reportingDb,
      stockResult,
      rules,
      referenceNowDate,
    );

    const matchedTier = selectApprovalTier(
      rules,
      priced.effective_discount_pct,
      priced.net_total,
    );

    let approverId: string | null = null;
    if (matchedTier.requires_manager_approval) {
      const regionFilter =
        matchedTier.approver_scope === "customer_region" ? customer.region : undefined;
      const candidates = reportingDb.getApproversByRole(matchedTier.approver_role, regionFilter);
      const primary = candidates[0];
      if (!primary) {
        throw new Error(
          `No approver found for role "${matchedTier.approver_role}" (region: ${regionFilter ?? "ALL"})`,
        );
      }
      const resolved = resolveAvailableApprover(primary, reportingDb, rules, referenceDate);
      approverId = resolved.approver_id;
    }

    results.push({
      draft_id: draft.draft_id,
      status: matchedTier.requires_manager_approval ? "approver_required" : "specialist_only",
      net_total: priced.net_total,
      effective_discount_pct: priced.effective_discount_pct,
      approver_id: approverId,
      specialist_review_flags: specialistReviewFlags,
      duplicate_of: null,
    });
  }

  return results;
}
