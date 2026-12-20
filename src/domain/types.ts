import { z } from "zod";

export const DraftLineSchema = z.object({
  line: z.number().int().positive(),
  part_number: z.string().min(1),
  description: z.string().min(1),
  quantity: z.number().positive(),
  unit: z.string().min(1),
  extraction_confidence: z.number().min(0).max(1),
});

export const DraftQuoteSchema = z.object({
  draft_id: z.string().min(1),
  rfq_id: z.string().min(1),
  customer_id: z.string().min(1),
  created_at: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
    message: "created_at must be a valid ISO-8601 timestamp",
  }),
  prepared_by: z.string().min(1),
  proposed_discount_pct: z.number().min(0).max(100),
  lines: z.array(DraftLineSchema).min(1),
  note: z.string().optional(),
});

export const DraftQuotesFileSchema = z.object({
  drafts: z.array(DraftQuoteSchema),
});

export type DraftLine = z.infer<typeof DraftLineSchema>;
export type DraftQuote = z.infer<typeof DraftQuoteSchema>;
export type DraftQuotesFile = z.infer<typeof DraftQuotesFileSchema>;

export interface SpecialistReviewFlag {
  line: number | null;
  reason: string;
}

export type RoutingStatus = "specialist_only" | "approver_required" | "duplicate";

export interface RoutingResult {
  draft_id: string;
  status: RoutingStatus;
  net_total: number | null;
  effective_discount_pct: number | null;
  approver_id: string | null;
  specialist_review_flags: SpecialistReviewFlag[];
  duplicate_of: string | null;
}
