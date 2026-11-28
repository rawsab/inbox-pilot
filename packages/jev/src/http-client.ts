/**
 * Thin TypeSafe System One client. Wire format per https://docs.typesafe.ai/api:
 * POST {model, state, questions} with `Authorization: Bearer <key>`; answers come
 * back keyed by question name.
 */

export type JsonContent = string | Record<string, unknown> | unknown[];

export type SystemOneQuestion =
  | {
      type: "noul";
      instructions?: JsonContent;
      criteria?: { true?: JsonContent; false?: JsonContent };
    }
  | {
      type: "choice";
      instructions?: JsonContent;
      /** Option name → description (null when the name says enough). 1–255 entries. */
      criteria: Record<string, JsonContent | null>;
    }
  | {
      type: "score";
      instructions?: JsonContent;
      /** Ordered level descriptions, level 0 first. 1–10 entries. */
      criteria: JsonContent[];
    };

export type SystemOneRequest = {
  model: string;
  state: JsonContent;
  questions: Record<string, SystemOneQuestion>;
};

export type NoulAnswer = { type: "noul"; noul: number };
export type ChoiceAnswer = {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
};
export type ScoreAnswer = {
  type: "score";
  score: number;
  confidence: number;
  legend: Record<string, unknown>;
  probabilities: Record<string, number>;
};
export type SystemOneAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export type SystemOneResponse = {
  model?: string;
  answers?: Record<string, SystemOneAnswer>;
  usage?: { input_tokens?: number; output_tokens?: number };
};

export type SystemOneClientOptions = {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries for 429/529/5xx and network errors. */
  maxRetries?: number;
};

/** Typed API failure. Bodies are never included: they may echo submitted mail. */
export class SystemOneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`systemone_http_${status}:${code}`);
  }

  /** Bad or missing key: retrying will not help. */
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isRetryable(): boolean {
    return this.status === 429 || this.status === 529 || this.status >= 500;
  }
}

const MAX_BACKOFF_MS = 30_000;

export class SystemOneClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(opts: SystemOneClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.typesafe.ai").replace(/\/$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxRetries = opts.maxRetries ?? 3;
  }

  async systemOne(body: SystemOneRequest): Promise<SystemOneResponse> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        res = await this.fetchImpl(`${this.baseUrl}/v1/systemone`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (attempt >= this.maxRetries) throw err;
        await sleep(backoffMs(attempt));
        continue;
      } finally {
        clearTimeout(timer);
      }

      if (res.ok) return (await res.json()) as SystemOneResponse;

      const error = new SystemOneError(res.status, await errorCode(res));
      if (!error.isRetryable || attempt >= this.maxRetries) throw error;
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, MAX_BACKOFF_MS)
          : backoffMs(attempt),
      );
    }
  }
}

/** Short machine code from an error body, e.g. "max_tokens_exceeded". */
async function errorCode(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  const detail = body?.detail;
  if (typeof detail === "string" && /^[a-z0-9_]{1,64}$/.test(detail)) return detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const code = (detail as { code?: unknown; type?: unknown }).code ??
      (detail as { type?: unknown }).type;
    if (typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code)) return code;
  }
  if (Array.isArray(detail)) return "validation_error";
  return res.statusText.toLowerCase().replace(/\W+/g, "_") || "error";
}

function backoffMs(attempt: number): number {
  const base = Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS);
  return base * (0.5 + Math.random());
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
