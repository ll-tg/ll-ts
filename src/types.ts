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
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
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
  telegramRequests: number;
  telegramErrors: number;
}
export interface RuntimeConfig {
  token: string;
  listenHost: string;
  listenPort: number;
  webhookPath: string;
  webhookSecret?: string;
  /** Optional root directory for safe relative-path multipart media uploads. */
  fileRoot?: string;
  queueCapacity: number;
  spoolPath?: string;
  deadLetterPath?: string;
  /** Maximum outbound Telegram API calls per second for this process (default 30). */
  telegramRequestsPerSecond?: number;
  workers: number;
  healthPath: string;
  readyPath: string;
  metricsPath: string;
  polling?: {
    enabled?: boolean;
    timeout?: number;
    timeoutSeconds?: number;
    offsetPath?: string;
  };
  tls?: { cert: string; key: string; ca?: string; requestCert?: boolean };
}
export const NINE_WORKERS = 9;
