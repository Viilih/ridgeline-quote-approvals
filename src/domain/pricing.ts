import Decimal from "decimal.js";
import type { ApprovalRules } from "../config/approvalRules.js";
import type { ContractPrice, ReportingDb } from "../data/reportingDb.js";
import type { DraftQuote, SpecialistReviewFlag } from "./types.js";

export type PriceSource = "contract" | "list";

export interface PricedLine {
  readonly line: number;
  readonly part_number: string;
  readonly quantity: number;
  readonly unit: string;
  readonly list_unit_price: number;
  readonly base_unit_price: number;
  readonly price_source: PriceSource;
  readonly net_unit_price: number;
  readonly list_line_total: number;
  readonly net_line_total: number;
  readonly expired_contract_valid_to: string | null;
}

export interface PricedQuote {
  readonly draft_id: string;
  readonly list_total: number;
  readonly net_total: number;
  readonly effective_discount_pct: number;
  readonly lines: readonly PricedLine[];
  readonly pricing_flags: readonly SpecialistReviewFlag[];
}

export interface PriceDraftOptions {
  draft: DraftQuote;
  reportingDb: ReportingDb;
  rules: ApprovalRules;
  referenceDate: string; // YYYY-MM-DD in reference timezone
}

/**
 * Extracts YYYY-MM-DD from an ISO-8601 timestamp string without UTC date drift.
 */
export function extractIsoDate(isoTimestamp: string | Date): string {
  if (typeof isoTimestamp === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(isoTimestamp.trim());
    if (match?.[1]) {
      return match[1];
    }
    return new Date(isoTimestamp).toISOString().slice(0, 10);
  }
  return isoTimestamp.toISOString().slice(0, 10);
}

function findValidContractPrice(
  contracts: readonly ContractPrice[],
  referenceDate: string,
): ContractPrice | undefined {
  const valid = contracts.filter(
    (cp) => cp.valid_from <= referenceDate && referenceDate <= cp.valid_to,
  );
  if (valid.length === 0) {
    return undefined;
  }
  return valid.reduce((best, current) =>
    new Decimal(current.contract_price).lt(best.contract_price) ? current : best,
  );
}

function findLatestExpiredContractPrice(
  contracts: readonly ContractPrice[],
  referenceDate: string,
): ContractPrice | undefined {
  const expired = contracts.filter((cp) => cp.valid_to < referenceDate);
  if (expired.length === 0) {
    return undefined;
  }
  return expired.reduce((latest, current) =>
    current.valid_to > latest.valid_to ? current : latest,
  );
}

/**
 * Prices a draft quote using Decimal.js (2 decimal places, ROUND_HALF_UP).
 * - Valid contract price (valid_from <= referenceDate <= valid_to) beats list price.
 * - Expired contract price falls back to list price and flags the line for specialist review.
 * - Applies draft.proposed_discount_pct on top of the line price (contract or list).
 * - Effective discount = 1 - (quote net total / quote list total), expressed as percentage.
 */
export function priceDraft(options: PriceDraftOptions): PricedQuote {
  const { draft, reportingDb, rules, referenceDate } = options;

  const discountPct = rules.pricing.apply_proposed_discount_on_line_price
    ? new Decimal(draft.proposed_discount_pct)
    : new Decimal(0);
  const discountMultiplier = new Decimal(1).minus(discountPct.div(100));

  let quoteListTotal = new Decimal(0);
  let quoteNetTotal = new Decimal(0);
  const pricedLines: PricedLine[] = [];
  const pricingFlags: SpecialistReviewFlag[] = [];

  for (const line of draft.lines) {
    const product = reportingDb.productsByPartNumber.get(line.part_number);
    if (!product) {
      throw new Error(
        `Product ${line.part_number} on draft ${draft.draft_id} line ${line.line} not found in reporting_db/products.csv`,
      );
    }

    const listUnitPrice = new Decimal(product.list_price);
    const contracts = reportingDb.getContractPrices(draft.customer_id, line.part_number);

    let baseUnitPrice = listUnitPrice;
    let priceSource: PriceSource = "list";
    let expiredContractValidTo: string | null = null;

    const validContract = rules.pricing.prefer_valid_contract_price
      ? findValidContractPrice(contracts, referenceDate)
      : undefined;

    if (validContract) {
      baseUnitPrice = new Decimal(validContract.contract_price);
      priceSource = "contract";
    } else {
      const expiredContract = findLatestExpiredContractPrice(contracts, referenceDate);
      if (expiredContract) {
        expiredContractValidTo = expiredContract.valid_to;
        if (rules.pricing.flag_expired_contract_price_for_specialist) {
          pricingFlags.push({
            line: line.line,
            reason: `Expired contract price (expired ${expiredContract.valid_to}); using list price`,
          });
        }
      }
    }

    const quantity = new Decimal(line.quantity);
    const netUnitPrice = baseUnitPrice.mul(discountMultiplier);
    const listLineTotal = listUnitPrice.mul(quantity);
    const netLineTotal = netUnitPrice.mul(quantity);

    quoteListTotal = quoteListTotal.plus(listLineTotal);
    quoteNetTotal = quoteNetTotal.plus(netLineTotal);

    pricedLines.push(
      Object.freeze({
        line: line.line,
        part_number: line.part_number,
        quantity: line.quantity,
        unit: line.unit,
        list_unit_price: listUnitPrice.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
        base_unit_price: baseUnitPrice.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
        price_source: priceSource,
        net_unit_price: netUnitPrice.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
        list_line_total: listLineTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
        net_line_total: netLineTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
        expired_contract_valid_to: expiredContractValidTo,
      }),
    );
  }

  const listTotalRounded = quoteListTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const netTotalRounded = quoteNetTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  const effectiveDiscountPct = quoteListTotal.isZero()
    ? new Decimal(0)
    : new Decimal(1)
        .minus(quoteNetTotal.div(quoteListTotal))
        .mul(100)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return Object.freeze({
    draft_id: draft.draft_id,
    list_total: listTotalRounded.toNumber(),
    net_total: netTotalRounded.toNumber(),
    effective_discount_pct: effectiveDiscountPct.toNumber(),
    lines: Object.freeze(pricedLines),
    pricing_flags: Object.freeze(pricingFlags),
  });
}
