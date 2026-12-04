export type TelegramUpdate = { update_id: number; [key: string]: unknown };
export type BotHandler = (
  update: TelegramUpdate,
  ctx: BotContext,
) => Promise<void> | void;
export interface UpdateMiddlewareDecision {
  allow?: boolean;
  reason?: string;
  tags?: string[];
  /** Optional transformed payload; update_id must remain unchanged. */
  update?: TelegramUpdate;
}
export type UpdateMiddleware = (
  update: TelegramUpdate,
  ctx: BotContext,
) =>
  | UpdateMiddlewareDecision
  | boolean
  | void
  | Promise<UpdateMiddlewareDecision | boolean | void>;
export interface ExternalStore {
  get<T>(key: string, signal?: AbortSignal): Promise<T | undefined>;
  set<T>(key: string, value: T, signal?: AbortSignal): Promise<void>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}
export interface BotContext {
  api: TelegramApi;
  /** Runtime-provided durable ordered action runner; absent in standalone contexts. */
  runActionBatch?: (
    updateId: number,
    actions: readonly { method: string; params: Record<string, unknown> }[],
  ) => Promise<unknown[]>;
  store?: ExternalStore;
  signal: AbortSignal;
  /** Bounded tags returned by the admission middleware for the current update. */
  middlewareTags?: readonly string[];
}
export type TelegramMethod = <T = unknown>(
  params?: Record<string, unknown>,
) => Promise<T>;
export interface TelegramApi {
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  callForm?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  callGet?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  callChecked?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  getUpdates?: TelegramMethod;
  sendMessage?: TelegramMethod;
  send_message?: TelegramMethod;
  answerCallbackQuery?: TelegramMethod;
  answer_callback_query?: TelegramMethod;
}
export interface Metrics {
  received: number;
  processed: number;
  failed: number;
  retried: number;
  deadLettered: number;
  queueDepth: number;
  queueInflight: number;
  queueSpoolBytes: number;
  telegramRequests: number;
  telegramErrors: number;
  dedupEvictions: number;
  webhookAccepted: number;
  webhookRejected: number;
  pollingRequests: number;
  pollingErrors: number;
  policyRejected: number;
  policyErrors: number;
  queueRejected: number;
  queueEnqueued: number;
  sharedQueueErrors: number;
}
export interface RuntimeConfig {
  token: string;
  listenHost: string;
  listenPort: number;
  webhookPath: string;
  /** Maximum accepted webhook request body size; defaults to 4 MiB. */
  webhookBodyLimitBytes?: number;
  webhookSecret?: string;
  /** Reject webhook delivery with 404; defaults to true when polling is enabled. */
  rejectWebhookUpdates?: boolean;
  /** Optional root directory for safe relative-path multipart media uploads. */
  fileRoot?: string;
  queueCapacity: number;
  spoolPath?: string;
  deadLetterPath?: string;
  /** Maximum durable dead-letter bytes; zero or omitted means unlimited. */
  deadLetterMaxBytes?: number;
  /** Handler failures allowed before dead-lettering (default: 8). */
  maxRetries?: number;
  /** Initial exponential retry delay in milliseconds (default: 250). */
  retryBaseDelayMs?: number;
  /** Maximum outbound Telegram API calls per second for this process (default 30). */
  telegramRequestsPerSecond?: number;
  /** Process-local webhook deduplication (10 minutes/100,000 IDs by default); false disables it. */
  webhookDedup?: { windowMs?: number; maxEntries?: number } | false;
  workers: number;
  healthPath: string;
  readyPath: string;
  metricsPath: string;
  polling?: {
    enabled?: boolean;
    limit?: number;
    timeout?: number;
    timeoutSeconds?: number;
    offsetPath?: string;
  };
  tls?: {
    cert: string;
    key: string;
    ca?: string;
    requestCert?: boolean;
    /** Opt-in file polling interval; omitted/0 disables reload, positive values enable it. */
    reloadIntervalMs?: number;
  };
}
export const NINE_WORKERS = 9;
