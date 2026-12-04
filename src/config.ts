import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { RuntimeConfig } from "./types.js";

function booleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export function configFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  const pollingEnabled = booleanEnv(env.LL_TS_POLLING);
  return {
    token: env.TELEGRAM_BOT_TOKEN ?? "",
    listenHost: env.LL_TS_HOST ?? "127.0.0.1",
    listenPort: Number(env.LL_TS_PORT ?? 8080),
    webhookPath: env.LL_TS_WEBHOOK_PATH ?? "/telegram/webhook",
    webhookBodyLimitBytes: Number(
      env.LL_TS_WEBHOOK_BODY_LIMIT_BYTES ?? 4 * 1024 * 1024,
    ),
    webhookSecret: env.LL_TS_WEBHOOK_SECRET,
    rejectWebhookUpdates: booleanEnv(env.LL_TS_REJECT_WEBHOOK_UPDATES),
    fileRoot: env.LL_TS_FILE_ROOT,
    queueCapacity: Number(env.LL_TS_QUEUE_CAPACITY ?? 1024),
    spoolPath: env.LL_TS_SPOOL_PATH,
    deadLetterPath: env.LL_TS_DLQ_PATH,
    deadLetterMaxBytes:
      env.LL_TS_DLQ_MAX_BYTES === undefined
        ? undefined
        : Number(env.LL_TS_DLQ_MAX_BYTES),
    maxRetries:
      env.LL_TS_MAX_RETRIES === undefined
        ? undefined
        : Number(env.LL_TS_MAX_RETRIES),
    retryBaseDelayMs:
      env.LL_TS_RETRY_BASE_DELAY_MS === undefined
        ? undefined
        : Number(env.LL_TS_RETRY_BASE_DELAY_MS),
    telegramRequestsPerSecond: Number(
      env.LL_TS_TELEGRAM_REQUESTS_PER_SECOND ?? 30,
    ),
    webhookDedup: booleanEnv(env.LL_TS_WEBHOOK_DEDUP_DISABLE)
      ? false
      : env.LL_TS_WEBHOOK_DEDUP_WINDOW_MS !== undefined ||
          env.LL_TS_WEBHOOK_DEDUP_MAX_ENTRIES !== undefined
        ? {
            windowMs: Number(env.LL_TS_WEBHOOK_DEDUP_WINDOW_MS ?? 600_000),
            maxEntries: Number(env.LL_TS_WEBHOOK_DEDUP_MAX_ENTRIES ?? 100_000),
          }
        : undefined,
    workers: Number(env.LL_TS_WORKERS ?? 9),
    healthPath: "/healthz",
    readyPath: "/readyz",
    metricsPath: "/metrics",
    polling:
      pollingEnabled === undefined &&
      !env.LL_TS_POLLING_TIMEOUT &&
      !env.LL_TS_POLLING_OFFSET_PATH
        ? undefined
        : {
            enabled: pollingEnabled ?? true,
            timeoutSeconds: Number(env.LL_TS_POLLING_TIMEOUT ?? 30),
            offsetPath: env.LL_TS_POLLING_OFFSET_PATH,
          },
  };
}

export async function loadConfig(path?: string): Promise<RuntimeConfig> {
  if (!path) return configFromEnv();
  const contents = await readFile(path, "utf8");
  const parsed = (
    path.toLowerCase().endsWith(".toml")
      ? parseToml(contents)
      : JSON.parse(contents)
  ) as Partial<RuntimeConfig>;
  const config = configFromEnv();
  const canonical = path.toLowerCase().endsWith(".toml")
    ? mapCanonicalToml(parsed as Record<string, unknown>, config)
    : parsed;
  return {
    ...config,
    ...canonical,
    polling: canonical.polling ?? config.polling,
  };
}

function mapCanonicalToml(
  parsed: Record<string, unknown>,
  defaults: RuntimeConfig,
): Partial<RuntimeConfig> {
  const hasCanonicalKeys = [
    "listen",
    "queue_capacity",
    "queue_spool_path",
    "telegram",
    "security",
    "runtime",
  ].some((key) => Object.hasOwn(parsed, key));
  if (!hasCanonicalKeys) return parsed as Partial<RuntimeConfig>;

  const result: Partial<RuntimeConfig> = {};
  if (typeof parsed.listen === "string") {
    const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(parsed.listen);
    if (!match) throw new Error("invalid canonical listen address");
    result.listenHost = match[1] ?? (match[2] || "0.0.0.0");
    result.listenPort = Number(match[3]);
  }
  if (typeof parsed.workers === "number" && parsed.workers > 0)
    result.workers = parsed.workers;
  if (typeof parsed.queue_capacity === "number" && parsed.queue_capacity > 0)
    result.queueCapacity = parsed.queue_capacity;
  if (typeof parsed.queue_spool_path === "string")
    result.spoolPath = parsed.queue_spool_path;

  const telegram = asRecord(parsed.telegram);
  const runtime = asRecord(parsed.runtime);
  const security = asRecord(parsed.security);
  if (typeof telegram.token === "string") result.token = telegram.token;
  if (typeof telegram.webhook_path === "string")
    result.webhookPath = telegram.webhook_path;
  if (typeof telegram.webhook_secret === "string")
    result.webhookSecret = telegram.webhook_secret;
  if (typeof telegram.mode === "string") {
    if (telegram.mode !== "webhook" && telegram.mode !== "polling")
      throw new Error("telegram.mode must be webhook or polling");
    result.polling = { enabled: telegram.mode === "polling" };
  }
  const polling = result.polling ?? defaults.polling ?? {};
  if (
    typeof telegram.polling_timeout_seconds === "number" ||
    typeof telegram.polling_offset_path === "string" ||
    typeof telegram.polling_limit === "number"
  ) {
    result.polling = {
      ...polling,
      ...(typeof telegram.polling_timeout_seconds === "number"
        ? { timeoutSeconds: telegram.polling_timeout_seconds }
        : {}),
      ...(typeof telegram.polling_offset_path === "string"
        ? { offsetPath: telegram.polling_offset_path }
        : {}),
      ...(typeof telegram.polling_limit === "number" &&
      telegram.polling_limit > 0
        ? { limit: telegram.polling_limit }
        : {}),
    };
  }
  if (typeof runtime.dead_letter_path === "string")
    result.deadLetterPath = runtime.dead_letter_path;
  if (typeof runtime.dead_letter_max_bytes === "number")
    result.deadLetterMaxBytes = runtime.dead_letter_max_bytes;
  if (typeof runtime.max_retries === "number")
    result.maxRetries = runtime.max_retries;
  if (typeof runtime.retry_base_seconds === "number")
    result.retryBaseDelayMs = runtime.retry_base_seconds * 1000;
  if (typeof runtime.metrics_path === "string")
    result.metricsPath = runtime.metrics_path;
  if (typeof security.webhook_secret === "string")
    result.webhookSecret = security.webhook_secret;
  if (typeof security.cert === "string" && typeof security.key === "string") {
    const requestCert = security.mtls === true;
    if (requestCert && typeof security.ca !== "string")
      throw new Error("security.mtls requires security.ca");
    const reloadEnabled = security.tls_auto_reload === true;
    const reloadSeconds =
      typeof security.tls_reload_seconds === "number" &&
      security.tls_reload_seconds > 0
        ? security.tls_reload_seconds
        : 30;
    result.tls = {
      cert: security.cert,
      key: security.key,
      ...(typeof security.ca === "string" ? { ca: security.ca } : {}),
      requestCert,
      ...(reloadEnabled ? { reloadIntervalMs: reloadSeconds * 1000 } : {}),
    };
  } else if (security.tls_auto_reload === true) {
    throw new Error(
      "security.tls_auto_reload requires security.cert and security.key",
    );
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Reject unusable or conflicting runtime settings before opening listeners or files. */
export function validateRuntimeConfig(config: RuntimeConfig): void {
  if (
    !Number.isInteger(config.listenPort) ||
    config.listenPort < 0 ||
    config.listenPort > 65535
  )
    throw new Error("listenPort must be an integer from 0 through 65535");
  if (typeof config.listenHost !== "string" || !config.listenHost.trim())
    throw new Error("listenHost must be a non-empty hostname or IP address");
  if (!Number.isSafeInteger(config.queueCapacity) || config.queueCapacity < 1)
    throw new Error("queueCapacity must be a positive safe integer");
  if (!Number.isSafeInteger(config.workers) || config.workers < 1)
    throw new Error("workers must be a positive safe integer");
  if (
    config.maxRetries !== undefined &&
    (!Number.isSafeInteger(config.maxRetries) ||
      config.maxRetries < 0 ||
      config.maxRetries > 1000)
  )
    throw new Error("maxRetries must be an integer from 0 through 1000");
  if (
    config.deadLetterMaxBytes !== undefined &&
    (!Number.isSafeInteger(config.deadLetterMaxBytes) ||
      config.deadLetterMaxBytes < 0 ||
      config.deadLetterMaxBytes > 2_147_483_647)
  )
    throw new Error(
      "deadLetterMaxBytes must be a safe integer from 0 through 2147483647",
    );
  if ((config.deadLetterMaxBytes ?? 0) > 0 && !config.deadLetterPath)
    throw new Error(
      "deadLetterPath is required when deadLetterMaxBytes is configured",
    );
  if (
    config.retryBaseDelayMs !== undefined &&
    (!Number.isSafeInteger(config.retryBaseDelayMs) ||
      config.retryBaseDelayMs < 1 ||
      config.retryBaseDelayMs > 60_000)
  )
    throw new Error("retryBaseDelayMs must be an integer from 1 through 60000");
  if (
    config.webhookBodyLimitBytes !== undefined &&
    (!Number.isSafeInteger(config.webhookBodyLimitBytes) ||
      config.webhookBodyLimitBytes < 1 ||
      config.webhookBodyLimitBytes > 50 * 1024 * 1024)
  )
    throw new Error(
      "webhookBodyLimitBytes must be a positive safe integer no larger than 50 MiB",
    );
  if (
    config.telegramRequestsPerSecond !== undefined &&
    (!Number.isFinite(config.telegramRequestsPerSecond) ||
      config.telegramRequestsPerSecond <= 0 ||
      config.telegramRequestsPerSecond > 1000)
  )
    throw new Error(
      "telegramRequestsPerSecond must be greater than 0 and at most 1000",
    );
  if (
    config.webhookDedup &&
    config.webhookDedup.windowMs !== undefined &&
    (!Number.isSafeInteger(config.webhookDedup.windowMs) ||
      config.webhookDedup.windowMs <= 0)
  )
    throw new Error("webhookDedup.windowMs must be a positive safe integer");
  if (
    config.webhookDedup &&
    config.webhookDedup.maxEntries !== undefined &&
    (!Number.isSafeInteger(config.webhookDedup.maxEntries) ||
      config.webhookDedup.maxEntries <= 0)
  )
    throw new Error("webhookDedup.maxEntries must be a positive safe integer");

  const endpoints = [
    ["webhookPath", config.webhookPath],
    ["healthPath", config.healthPath],
    ["readyPath", config.readyPath],
    ["metricsPath", config.metricsPath],
  ] as const;
  const seen = new Set<string>();
  for (const [name, value] of endpoints) {
    if (
      typeof value !== "string" ||
      !value.startsWith("/") ||
      value.startsWith("//") ||
      value.includes("?") ||
      value.includes("#")
    )
      throw new Error(
        `${name} must be an absolute URL path without a query or fragment`,
      );
    if (seen.has(value))
      throw new Error(`Runtime endpoint path is duplicated: ${value}`);
    seen.add(value);
  }

  const pollingTimeout =
    config.polling?.timeoutSeconds ?? config.polling?.timeout;
  if (
    pollingTimeout !== undefined &&
    (!Number.isSafeInteger(pollingTimeout) || pollingTimeout < 0)
  )
    throw new Error("polling timeout must be a non-negative integer");
  if (
    config.polling?.limit !== undefined &&
    (!Number.isSafeInteger(config.polling.limit) ||
      config.polling.limit < 1 ||
      config.polling.limit > 100)
  )
    throw new Error("polling limit must be an integer from 1 through 100");
  if (config.polling?.enabled && config.polling.offsetPath && !config.spoolPath)
    throw new Error("Polling with a persistent offset requires spoolPath");

  if (config.tls && (!config.tls.cert.trim() || !config.tls.key.trim()))
    throw new Error("TLS cert and key paths must be non-empty");
  if (
    config.tls?.reloadIntervalMs !== undefined &&
    (!Number.isSafeInteger(config.tls.reloadIntervalMs) ||
      (config.tls.reloadIntervalMs !== 0 &&
        config.tls.reloadIntervalMs < 100) ||
      config.tls.reloadIntervalMs > 3_600_000)
  )
    throw new Error(
      "tls.reloadIntervalMs must be 0 or an integer from 100 through 3600000",
    );

  const persistencePaths = [
    config.spoolPath,
    config.deadLetterPath,
    config.polling?.offsetPath,
  ].filter((value): value is string => value !== undefined);
  if (persistencePaths.some((value) => !value.trim()))
    throw new Error("Configured persistence paths must be non-empty");
  const normalizedPaths = persistencePaths.map((value) => resolve(value));
  if (new Set(normalizedPaths).size !== normalizedPaths.length)
    throw new Error(
      "Spool, dead-letter, and polling-offset paths must be distinct",
    );
}
