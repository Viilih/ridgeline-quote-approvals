import { readFileSync } from "node:fs";
import { z } from "zod";

const ApprovalTierSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  approver_role: z.string().min(1),
  approver_scope: z.enum(["global", "customer_region"]),
  min_effective_discount_pct_exclusive: z.number().nonnegative().optional(),
  max_effective_discount_pct: z.number().nonnegative().optional(),
  min_net_total_inclusive: z.number().nonnegative().optional(),
  max_net_total_exclusive: z.number().positive().optional(),
  requires_manager_approval: z.boolean(),
});

export const ApprovalRulesSchema = z.object({
  version: z.string().min(1),
  policy_name: z.string().min(1),
  always: z.object({
    require_human_signoff: z.boolean(),
    final_approver_role: z.string().min(1),
    price_source: z.literal("reporting_db"),
    require_human_approval_for_price_change: z.boolean(),
  }),
  pricing: z.object({
    prefer_valid_contract_price: z.boolean(),
    flag_expired_contract_price_for_specialist: z.boolean(),
    apply_proposed_discount_on_line_price: z.boolean(),
    effective_discount_formula: z.string().min(1),
  }),
  approval_tiers: z.array(ApprovalTierSchema).min(1),
  routing: z.object({
    specialist_role: z.string().min(1),
    prefer_draft_preparer_if_specialist: z.boolean(),
    use_backup_when_out_of_office: z.boolean(),
    max_backup_hops: z.number().int().positive(),
  }),
  specialist_review_flags: z.object({
    min_extraction_confidence: z.number().min(0).max(1),
    flag_out_of_stock_all_warehouses: z.boolean(),
    flag_part_not_found_in_stock_api: z.boolean(),
    flag_stock_api_unavailable: z.boolean(),
    max_stock_age_hours: z.number().positive(),
    max_reporting_db_age_hours: z.number().positive(),
  }),
  duplicates: z.object({
    window_hours: z.number().positive(),
    match_fields: z.array(z.string().min(1)).min(1),
    prevent_duplicate_approval_request: z.boolean(),
  }),
  audit: z.object({
    enabled: z.boolean(),
    record_actor: z.boolean(),
    record_action: z.boolean(),
    record_timestamp: z.boolean(),
    record_before_after_on_edit: z.boolean(),
  }),
});

export type ApprovalTierRule = z.infer<typeof ApprovalTierSchema>;
export type ApprovalRules = z.infer<typeof ApprovalRulesSchema>;

export function loadApprovalRules(filePath: string): ApprovalRules {
  const raw = readFileSync(filePath, "utf-8");
  const parsed: unknown = JSON.parse(raw);
  return ApprovalRulesSchema.parse(parsed);
}
