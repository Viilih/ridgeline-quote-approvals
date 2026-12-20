import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { loadApprovalRules, type ApprovalRules } from "../config/approvalRules.js";
import { loadEnv, type AppEnv } from "../config/env.js";
import { loadReportingDb, type Approver, type ReportingDb } from "../data/reportingDb.js";
import { createQuoteStore, type QuoteStore } from "../store/quoteStore.js";

export interface CreateAppOptions {
  env?: AppEnv;
  rules?: ApprovalRules;
  reportingDb?: ReportingDb;
  store?: QuoteStore;
  nowFn?: () => string;
}

interface AuthedLocals {
  actor: Approver;
}

function getActor(res: Response): Approver {
  return (res.locals as AuthedLocals).actor;
}

function extractNote(body: unknown): string | undefined {
  if (body && typeof body === "object" && "note" in body) {
    const note = (body as { note?: unknown }).note;
    if (typeof note === "string" && note.trim().length > 0) {
      return note.trim();
    }
  }
  return undefined;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const appEnv = options.env ?? loadEnv();
  const rules = options.rules ?? loadApprovalRules(appEnv.APPROVAL_RULES_PATH);
  const reportingDb =
    options.reportingDb ??
    loadReportingDb({
      reportingDbDir: appEnv.REPORTING_DB_DIR,
      referenceNow: appEnv.referenceNowDate,
      maxExportAgeHours: rules.specialist_review_flags.max_reporting_db_age_hours,
    });
  const store = options.store ?? createQuoteStore(appEnv.STORE_PATH);
  const nowFn = options.nowFn ?? (() => new Date().toISOString());

  const isSpecialist = (actor: Approver): boolean =>
    actor.role === rules.routing.specialist_role;

  const app = express();
  app.use(express.json());

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  // RBAC middleware for all /quotes endpoints via X-User-Id header
  const requireUser = (req: Request, res: Response, next: NextFunction): void => {
    const rawHeader = req.header("x-user-id");
    const userId = rawHeader?.trim();
    if (!userId) {
      res.status(401).json({
        error: "unauthorized",
        message: "Missing X-User-Id header",
      });
      return;
    }

    const actor = reportingDb.approversById.get(userId);
    if (!actor) {
      res.status(403).json({
        error: "forbidden",
        message: `User '${userId}' is not authorized`,
      });
      return;
    }

    (res.locals as AuthedLocals).actor = actor;
    next();
  };

  app.use("/quotes", requireUser);

  // GET /quotes (reads fresh from disk on every request)
  app.get("/quotes", (req: Request, res: Response) => {
    const statusFilter =
      typeof req.query.status === "string" && req.query.status.trim().length > 0
        ? req.query.status.trim()
        : undefined;

    const quotes = store.listQuotes();
    const filtered = statusFilter ? quotes.filter((q) => q.status === statusFilter) : quotes;
    res.status(200).json(filtered);
  });

  // GET /quotes/:id
  app.get("/quotes/:id", (req: Request, res: Response) => {
    const id = String(req.params.id);
    const quote = store.getQuoteById(id);
    if (!quote) {
      res.status(404).json({ error: "not_found", message: `Quote '${id}' not found` });
      return;
    }
    res.status(200).json(quote);
  });

  // GET /quotes/:id/audit-log
  app.get("/quotes/:id/audit-log", (req: Request, res: Response) => {
    const id = String(req.params.id);
    const auditLog = store.getAuditLog(id);
    if (!auditLog) {
      res.status(404).json({ error: "not_found", message: `Quote '${id}' not found` });
      return;
    }
    res.status(200).json(auditLog);
  });

  // POST /quotes/:id/review (specialists only)
  app.post("/quotes/:id/review", (req: Request, res: Response) => {
    const actor = getActor(res);
    if (!isSpecialist(actor)) {
      res.status(403).json({
        error: "forbidden",
        message: "Only quote specialists may review quotes",
      });
      return;
    }

    const id = String(req.params.id);
    const quote = store.getQuoteById(id);
    if (!quote) {
      res.status(404).json({ error: "not_found", message: `Quote '${id}' not found` });
      return;
    }

    if (quote.routing_status === "duplicate") {
      res.status(409).json({
        error: "invalid_state",
        message: `Quote '${id}' is a duplicate of '${quote.duplicate_of}' and cannot be reviewed`,
      });
      return;
    }

    if (quote.status === "approved" || quote.status === "rejected" || quote.status === "reviewed") {
      res.status(409).json({
        error: "invalid_state",
        message: `Quote '${id}' cannot be reviewed from status '${quote.status}'`,
      });
      return;
    }

    const updated = store.transitionQuote(id, "reviewed", {
      actor: actor.approver_id,
      role: actor.role,
      action: "review",
      timestamp: nowFn(),
      note: extractNote(req.body),
    });

    res.status(200).json(updated);
  });

  // POST /quotes/:id/approve
  app.post("/quotes/:id/approve", (req: Request, res: Response) => {
    const actor = getActor(res);
    const id = String(req.params.id);
    const quote = store.getQuoteById(id);
    if (!quote) {
      res.status(404).json({ error: "not_found", message: `Quote '${id}' not found` });
      return;
    }

    if (quote.routing_status === "duplicate") {
      res.status(409).json({
        error: "invalid_state",
        message: `Quote '${id}' is a duplicate of '${quote.duplicate_of}' and cannot be approved`,
      });
      return;
    }

    if (quote.routing_status === "specialist_only") {
      if (!isSpecialist(actor)) {
        res.status(403).json({
          error: "forbidden",
          message: "Only quote specialists may approve specialist_only quotes",
        });
        return;
      }
    } else if (quote.routing_status === "approver_required") {
      if (actor.approver_id !== quote.approver_id) {
        res.status(403).json({
          error: "forbidden",
          message: `Only routed approver '${quote.approver_id}' may approve this quote`,
        });
        return;
      }
    }

    if (quote.status === "approved" || quote.status === "rejected") {
      res.status(409).json({
        error: "invalid_state",
        message: `Quote '${id}' is already '${quote.status}'`,
      });
      return;
    }

    const updated = store.transitionQuote(id, "approved", {
      actor: actor.approver_id,
      role: actor.role,
      action: "approve",
      timestamp: nowFn(),
      note: extractNote(req.body),
    });

    res.status(200).json(updated);
  });

  // POST /quotes/:id/reject
  app.post("/quotes/:id/reject", (req: Request, res: Response) => {
    const actor = getActor(res);
    const id = String(req.params.id);
    const quote = store.getQuoteById(id);
    if (!quote) {
      res.status(404).json({ error: "not_found", message: `Quote '${id}' not found` });
      return;
    }

    if (quote.routing_status === "duplicate") {
      res.status(409).json({
        error: "invalid_state",
        message: `Quote '${id}' is a duplicate of '${quote.duplicate_of}' and cannot be rejected`,
      });
      return;
    }

    if (quote.routing_status === "specialist_only") {
      if (!isSpecialist(actor)) {
        res.status(403).json({
          error: "forbidden",
          message: "Only quote specialists may reject specialist_only quotes",
        });
        return;
      }
    } else if (quote.routing_status === "approver_required") {
      if (actor.approver_id !== quote.approver_id) {
        res.status(403).json({
          error: "forbidden",
          message: `Only routed approver '${quote.approver_id}' may reject this quote`,
        });
        return;
      }
    }

    if (quote.status === "approved" || quote.status === "rejected") {
      res.status(409).json({
        error: "invalid_state",
        message: `Quote '${id}' is already '${quote.status}'`,
      });
      return;
    }

    const updated = store.transitionQuote(id, "rejected", {
      actor: actor.approver_id,
      role: actor.role,
      action: "reject",
      timestamp: nowFn(),
      note: extractNote(req.body),
    });

    res.status(200).json(updated);
  });

  // PATCH /quotes/:id -> 501 stub for valid authenticated users (e.g. S01)
  app.patch("/quotes/:id", (req: Request, res: Response) => {
    res.status(501).json({
      error: "not_implemented",
      message: `Editing quote '${String(req.params.id)}' is not yet implemented`,
    });
  });

  return app;
}
