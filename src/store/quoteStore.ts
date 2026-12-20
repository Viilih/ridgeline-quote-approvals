import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { DraftQuote, RoutingResult, RoutingStatus, SpecialistReviewFlag } from "../domain/types.js";

export type QuoteWorkflowStatus =
  | "specialist_only"
  | "approver_required"
  | "duplicate"
  | "reviewed"
  | "approved"
  | "rejected";

export const AuditLogEntrySchema = z.object({
  actor: z.string().min(1),
  role: z.string().min(1),
  action: z.string().min(1),
  timestamp: z.string().min(1),
  statusBefore: z.string().nullable(),
  statusAfter: z.string().min(1),
  note: z.string().optional(),
});

export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export const StoredQuoteSchema = z.object({
  draft_id: z.string().min(1),
  rfq_id: z.string().min(1),
  customer_id: z.string().min(1),
  created_at: z.string().min(1),
  prepared_by: z.string().min(1),
  proposed_discount_pct: z.number(),
  lines: z.array(
    z.object({
      line: z.number().int().positive(),
      part_number: z.string().min(1),
      description: z.string().min(1),
      quantity: z.number().positive(),
      unit: z.string().min(1),
      extraction_confidence: z.number().min(0).max(1),
    }),
  ),
  routing_status: z.enum(["specialist_only", "approver_required", "duplicate"]),
  status: z.enum([
    "specialist_only",
    "approver_required",
    "duplicate",
    "reviewed",
    "approved",
    "rejected",
  ]),
  net_total: z.number().nullable(),
  effective_discount_pct: z.number().nullable(),
  approver_id: z.string().nullable(),
  specialist_review_flags: z.array(
    z.object({
      line: z.number().int().positive().nullable(),
      reason: z.string().min(1),
    }),
  ),
  duplicate_of: z.string().nullable(),
  audit_log: z.array(AuditLogEntrySchema),
});

export const StoreDataSchema = z.object({
  quotes: z.array(StoredQuoteSchema),
});

export type StoredQuote = z.infer<typeof StoredQuoteSchema>;
export type StoreData = z.infer<typeof StoreDataSchema>;

export interface SeedQuoteInput {
  draft: DraftQuote;
  routing: RoutingResult;
}

export class QuoteStore {
  private readonly storePath: string;

  constructor(storePath: string) {
    this.storePath = storePath;
  }

  /**
   * Always reads fresh from disk so every API request sees the latest state.
   */
  readAll(): StoreData {
    if (!existsSync(this.storePath)) {
      return { quotes: [] };
    }
    const raw = readFileSync(this.storePath, "utf-8");
    return StoreDataSchema.parse(JSON.parse(raw));
  }

  listQuotes(): StoredQuote[] {
    return this.readAll().quotes;
  }

  getQuoteById(draftId: string): StoredQuote | undefined {
    return this.readAll().quotes.find((q) => q.draft_id === draftId);
  }

  getAuditLog(draftId: string): AuditLogEntry[] | undefined {
    const quote = this.getQuoteById(draftId);
    return quote ? [...quote.audit_log] : undefined;
  }

  /**
   * Seeds the store from processed drafts + routing results with an initial
   * append-only audit entry for each quote.
   */
  seed(entries: readonly SeedQuoteInput[], timestamp: string): StoreData {
    const quotes: StoredQuote[] = entries.map(({ draft, routing }) => {
      const initialAudit: AuditLogEntry = {
        actor: "system",
        role: "system",
        action: "seeded",
        timestamp,
        statusBefore: null,
        statusAfter: routing.status,
      };

      const routingStatus: RoutingStatus = routing.status;
      const flags: SpecialistReviewFlag[] = routing.specialist_review_flags.map((f) => ({
        line: f.line,
        reason: f.reason,
      }));

      return {
        draft_id: draft.draft_id,
        rfq_id: draft.rfq_id,
        customer_id: draft.customer_id,
        created_at: draft.created_at,
        prepared_by: draft.prepared_by,
        proposed_discount_pct: draft.proposed_discount_pct,
        lines: draft.lines.map((l) => ({ ...l })),
        routing_status: routingStatus,
        status: routing.status,
        net_total: routing.net_total,
        effective_discount_pct: routing.effective_discount_pct,
        approver_id: routing.approver_id,
        specialist_review_flags: flags,
        duplicate_of: routing.duplicate_of,
        audit_log: [initialAudit],
      };
    });

    const data: StoreData = { quotes };
    this.writeAll(data);
    return data;
  }

  /**
   * Updates a quote's status and appends an immutable entry to its audit_log.
   * Never deletes or modifies existing audit_log entries.
   */
  transitionQuote(
    draftId: string,
    nextStatus: QuoteWorkflowStatus,
    audit: {
      actor: string;
      role: string;
      action: string;
      timestamp: string;
      note?: string;
    },
  ): StoredQuote | undefined {
    const data = this.readAll();
    const index = data.quotes.findIndex((q) => q.draft_id === draftId);
    if (index === -1) {
      return undefined;
    }

    const existing = data.quotes[index]!;
    const newEntry: AuditLogEntry = {
      actor: audit.actor,
      role: audit.role,
      action: audit.action,
      timestamp: audit.timestamp,
      statusBefore: existing.status,
      statusAfter: nextStatus,
      ...(audit.note !== undefined ? { note: audit.note } : {}),
    };

    const updated: StoredQuote = {
      ...existing,
      status: nextStatus,
      audit_log: [...existing.audit_log, newEntry],
    };

    data.quotes[index] = updated;
    this.writeAll(data);
    return updated;
  }

  private writeAll(data: StoreData): void {
    mkdirSync(dirname(this.storePath), { recursive: true });
    writeFileSync(this.storePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  }
}

export function createQuoteStore(storePath: string): QuoteStore {
  return new QuoteStore(storePath);
}
