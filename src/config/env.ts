import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

export const DEFAULT_ENV = {
  PORT: 3000,
  STOCK_API_URL: "http://localhost:8080",
  REPORTING_DB_DIR: "data/reporting_db",
  APPROVAL_RULES_PATH: "config/approval_rules.json",
  DRAFT_QUOTES_PATH: "data/draft_quotes.json",
  OUTPUT_PATH: "outputs/routing_results.json",
  STORE_PATH: "outputs/store.json",
  REFERENCE_NOW: "2026-10-12T09:30:00-05:00",
} as const;

function emptyToUndefined(value: unknown): unknown {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
}

const EnvSchema = z.object({
  PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().max(65535).default(DEFAULT_ENV.PORT),
  ),
  STOCK_API_URL: z.preprocess(
    emptyToUndefined,
    z.string().url().default(DEFAULT_ENV.STOCK_API_URL),
  ),
  REPORTING_DB_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default(DEFAULT_ENV.REPORTING_DB_DIR),
  ),
  APPROVAL_RULES_PATH: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default(DEFAULT_ENV.APPROVAL_RULES_PATH),
  ),
  DRAFT_QUOTES_PATH: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default(DEFAULT_ENV.DRAFT_QUOTES_PATH),
  ),
  OUTPUT_PATH: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default(DEFAULT_ENV.OUTPUT_PATH),
  ),
  STORE_PATH: z.preprocess(
    emptyToUndefined,
    z.string().min(1).default(DEFAULT_ENV.STORE_PATH),
  ),
  REFERENCE_NOW: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .refine((val) => !Number.isNaN(Date.parse(val)), {
        message: "REFERENCE_NOW must be a valid ISO-8601 timestamp",
      })
      .default(DEFAULT_ENV.REFERENCE_NOW),
  ),
});

export type AppEnv = z.infer<typeof EnvSchema> & {
  referenceNowDate: Date;
};

export function loadEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = EnvSchema.parse({
    PORT: source.PORT,
    STOCK_API_URL: source.STOCK_API_URL,
    REPORTING_DB_DIR: source.REPORTING_DB_DIR,
    APPROVAL_RULES_PATH: source.APPROVAL_RULES_PATH,
    DRAFT_QUOTES_PATH: source.DRAFT_QUOTES_PATH,
    OUTPUT_PATH: source.OUTPUT_PATH,
    STORE_PATH: source.STORE_PATH,
    REFERENCE_NOW: source.REFERENCE_NOW,
  });

  return {
    ...parsed,
    referenceNowDate: new Date(parsed.REFERENCE_NOW),
  };
}

export const env: AppEnv = loadEnv();
