import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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
    webhookSecret: env.LL_TS_WEBHOOK_SECRET,
    fileRoot: env.LL_TS_FILE_ROOT,
    queueCapacity: Number(env.LL_TS_QUEUE_CAPACITY ?? 1024),
    spoolPath: env.LL_TS_SPOOL_PATH,
    deadLetterPath: env.LL_TS_DLQ_PATH,
    telegramRequestsPerSecond: Number(
      env.LL_TS_TELEGRAM_REQUESTS_PER_SECOND ?? 30,
    ),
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
  const parsed = JSON.parse(
    await readFile(path, "utf8"),
  ) as Partial<RuntimeConfig>;
  return {
    ...configFromEnv(),
    ...parsed,
    polling: parsed.polling ?? configFromEnv().polling,
  };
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
    config.telegramRequestsPerSecond !== undefined &&
    (!Number.isFinite(config.telegramRequestsPerSecond) ||
      config.telegramRequestsPerSecond <= 0 ||
      config.telegramRequestsPerSecond > 1000)
  )
    throw new Error(
      "telegramRequestsPerSecond must be greater than 0 and at most 1000",
    );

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
  if (config.polling?.enabled && config.polling.offsetPath && !config.spoolPath)
    throw new Error("Polling with a persistent offset requires spoolPath");

  if (config.tls && (!config.tls.cert.trim() || !config.tls.key.trim()))
    throw new Error("TLS cert and key paths must be non-empty");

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
