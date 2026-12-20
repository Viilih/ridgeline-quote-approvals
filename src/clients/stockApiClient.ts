import { z } from "zod";

const MAX_BATCH_SIZE = 50;

const StockItemResponseSchema = z.object({
  part_number: z.string().min(1),
  warehouses: z.record(z.string(), z.number().nonnegative()),
  as_of: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
    message: "as_of must be a valid ISO-8601 timestamp",
  }),
});

const StockBatchResponseSchema = z.object({
  items: z.array(StockItemResponseSchema),
  not_found: z.array(z.string()),
});

const ServiceUnavailableSchema = z.object({
  error: z.string().optional(),
  retry_after_seconds: z.number().nonnegative().optional(),
});

export interface StockItem {
  readonly part_number: string;
  readonly warehouses: Readonly<Record<string, number>>;
  readonly total_quantity: number;
  readonly as_of: string;
}

export interface StockBatchResult {
  readonly items: Readonly<Record<string, StockItem>>;
  readonly notFound: readonly string[];
  readonly unavailable: readonly string[];
  readonly degraded: boolean;
  readonly errors: readonly string[];
}

export interface StockApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxBatchSize?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function toStockItem(raw: z.infer<typeof StockItemResponseSchema>): StockItem {
  const total = Object.values(raw.warehouses).reduce((sum, qty) => sum + qty, 0);
  return Object.freeze({
    part_number: raw.part_number,
    warehouses: Object.freeze({ ...raw.warehouses }),
    total_quantity: total,
    as_of: raw.as_of,
  });
}

/**
 * Strictly read-only HTTP client for the Ridgeline Stock API.
 * Uses GET /v1/stock?part_numbers=... in batches (max 50), with per-attempt timeouts,
 * exponential backoff retries on 503 / transient failures, and graceful degradation
 * when retries are exhausted.
 */
export class StockApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxBatchSize: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(options: StockApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 200;
    this.maxDelayMs = options.maxDelayMs ?? 5000;
    this.maxBatchSize = Math.min(Math.max(options.maxBatchSize ?? MAX_BATCH_SIZE, 1), MAX_BATCH_SIZE);
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  async checkHealth(): Promise<boolean> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/v1/health`);
      if (!response.ok) {
        return false;
      }
      const data = (await response.json()) as { status?: string };
      return data.status === "ok";
    } catch {
      return false;
    }
  }

  async getStockBatch(partNumbers: readonly string[]): Promise<StockBatchResult> {
    const uniquePartNumbers = Array.from(
      new Set(partNumbers.map((pn) => pn.trim()).filter((pn) => pn.length > 0)),
    );

    if (uniquePartNumbers.length === 0) {
      return {
        items: {},
        notFound: [],
        unavailable: [],
        degraded: false,
        errors: [],
      };
    }

    const items: Record<string, StockItem> = {};
    const notFound: string[] = [];
    const unavailable: string[] = [];
    const errors: string[] = [];

    const chunks = chunkArray(uniquePartNumbers, this.maxBatchSize);

    for (const chunk of chunks) {
      const chunkResult = await this.fetchChunkWithRetry(chunk);
      if (chunkResult.ok) {
        for (const item of chunkResult.data.items) {
          items[item.part_number] = toStockItem(item);
        }
        notFound.push(...chunkResult.data.not_found);
      } else {
        // Graceful fallback: mark all part numbers in the failed chunk as unavailable
        unavailable.push(...chunk);
        errors.push(chunkResult.error);
      }
    }

    return {
      items,
      notFound,
      unavailable,
      degraded: unavailable.length > 0,
      errors,
    };
  }

  private async fetchChunkWithRetry(
    chunk: readonly string[],
  ): Promise<
    | { ok: true; data: z.infer<typeof StockBatchResponseSchema> }
    | { ok: false; error: string }
  > {
    const query = encodeURIComponent(chunk.join(","));
    const url = `${this.baseUrl}/v1/stock?part_numbers=${query}`;
    const totalAttempts = this.maxRetries + 1;
    let lastError = "Unknown stock API error";

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      try {
        const response = await this.fetchWithTimeout(url);

        if (response.status === 503) {
          const retryAfterMs = await this.extractRetryAfterMs(response);
          lastError = `Stock API returned 503 Service Unavailable (attempt ${attempt + 1}/${totalAttempts})`;
          if (attempt < totalAttempts - 1) {
            const delayMs = this.computeBackoffMs(attempt, retryAfterMs);
            await this.sleepFn(delayMs);
            continue;
          }
          break;
        }

        if (!response.ok) {
          lastError = `Stock API returned HTTP ${response.status} for batch of ${chunk.length} part(s)`;
          break;
        }

        const json: unknown = await response.json();
        const parsed = StockBatchResponseSchema.parse(json);
        return { ok: true, data: parsed };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastError = `Stock API request failed (attempt ${attempt + 1}/${totalAttempts}): ${message}`;
        if (attempt < totalAttempts - 1) {
          const delayMs = this.computeBackoffMs(attempt, undefined);
          await this.sleepFn(delayMs);
          continue;
        }
      }
    }

    return { ok: false, error: lastError };
  }

  private async fetchWithTimeout(url: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);

    try {
      return await this.fetchFn(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async extractRetryAfterMs(response: Response): Promise<number | undefined> {
    const header = response.headers.get("retry-after");
    if (header !== null) {
      const seconds = Number(header);
      if (!Number.isNaN(seconds) && seconds >= 0) {
        return seconds * 1000;
      }
    }

    try {
      const body: unknown = await response.json();
      const parsed = ServiceUnavailableSchema.safeParse(body);
      if (parsed.success && parsed.data.retry_after_seconds !== undefined) {
        return parsed.data.retry_after_seconds * 1000;
      }
    } catch {
      // Ignore unparseable 503 body
    }

    return undefined;
  }

  private computeBackoffMs(attempt: number, retryAfterMs: number | undefined): number {
    const exponentialMs = this.baseDelayMs * Math.pow(2, attempt);
    const desiredMs =
      retryAfterMs !== undefined ? Math.max(exponentialMs, retryAfterMs) : exponentialMs;
    return Math.min(desiredMs, this.maxDelayMs);
  }
}

export function createStockApiClient(options: StockApiClientOptions): StockApiClient {
  return new StockApiClient(options);
}
