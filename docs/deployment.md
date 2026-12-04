# Deployment

Build in CI with `npm ci && npm run build`, then deploy the compiled `dist/` output and required runtime files to a Node.js 20+ host. Use a dedicated service account, a persistent directory such as `/var/lib/ll-ts` for spool/DLQ files, and a reverse proxy terminating public TLS. Forward only `/telegram/webhook` to the process and keep `/healthz`, `/readyz`, and `/metrics` private.

A minimal service command is:

```sh
/usr/bin/node /opt/ll-ts/dist/cli.js /etc/ll-ts/config.json
```

Configure restart-on-failure, a stop timeout long enough for queued work, and environment-file permissions appropriate for the bot token. Verify `GET /healthz` after start and `GET /readyz` before routing traffic. Preserve the spool directory across restarts so replay can occur.

Startup rejects invalid listener ports, empty hosts, non-positive queue/worker counts, duplicate endpoint paths, negative polling timeouts, and paths that alias between the update spool, dead-letter file, and polling offset. Workers are process-local and currently capped at nine. Keep one runtime process per spool file; the framed binary spool is not a shared/distributed queue and does not coordinate active consumers across replicas.

Polling can be enabled with `polling.enabled: true`, `polling.timeoutSeconds` (Telegram long-poll timeout, capped at 50 seconds), and a persistent `polling.offsetPath`. A configured polling offset requires `spoolPath`; startup fails rather than committing offsets for updates held only in memory. Each update is durably queued before the next offset is persisted. The polling loop shares queue retries and the dead-letter file and is stopped with the runtime. Webhook mode remains the default when polling is omitted or disabled.

Spool and dead-letter appends are flushed before acceptance/acknowledgement, and the spool is compacted through an atomic file replacement. Queue spool and action-progress records use versioned framed binary persistence, not JSONL. Newly written persistence files are set to mode `0600`; retain backups and disk monitoring because the queue remains an at-least-once mechanism (a crash after a Telegram side effect but before acknowledgement can repeat that side effect).

For a source entrypoint deployment, invoke the launcher rather than Node directly:

```sh
/usr/bin/ll-ts /opt/app/main.ts
```

The launcher compiles the TypeScript entrypoint, injects the framework at `globalThis.lazygram` for zero-import programs, then starts the exported bot. Either `main.ts` or `bot.ts` can be launched by itself; neither imports or requires the other. Export the bot as `default` or as a named `bot`; it must provide `start()` and may provide `stop()`. Do not call `start()` in the source entrypoint. The launcher calls `stop()` on `SIGINT` or `SIGTERM`. Direct `node` execution of `main.ts`, `bot.ts`, or their compiled output does not provide the global injection or CLI-managed lifecycle.

Set `LL_TS_FILE_ROOT` or `fileRoot` in runtime configuration to allow relative local media uploads. The transport rejects absolute paths, traversal, symlink escapes, non-regular files, and files larger than 16 MiB; do not treat this option as general filesystem access.

## Configuration and validation

The `--config` file is a JSON `RuntimeConfig`; `telegramRequestsPerSecond` sets the process-local outbound Telegram API pace (default 30; valid range `> 0` through 1000). `maxRetries` (default 8; range 0–1000) sets handler failures allowed before dead-lettering, and `retryBaseDelayMs` (default 250 ms; range 1–60,000 ms) sets the first exponential retry delay. Backoff doubles up to six steps. Environment overrides are `LL_TS_TELEGRAM_REQUESTS_PER_SECOND`, `LL_TS_MAX_RETRIES`, and `LL_TS_RETRY_BASE_DELAY_MS`; Go-style TOML supports `[runtime] max_retries` and `retry_base_seconds`. The retry count/delay are independent of Telegram 429 responses, which are surfaced but not automatically retried. Keep a checked-in example or document every field used by `src/config.ts` when adding deployment settings. The launcher starts the exported default `bot` or named `bot`, calls `start()`, and invokes `stop()` on shutdown. Native examples are intentionally excluded from the ordinary TypeScript build, so CI should parse/transpile those examples explicitly if they are part of a release guarantee.

The runtime fetches `api.min.json` before shortest-syntax startup. Treat schema availability as an operational dependency and fail closed when the fetch or validation fails.

## Optional shared inbox transfer

A runtime may be given an explicit `sharedQueue` backend together with coordination membership settings. Webhook and polling admissions are then durably routed to a member-owned inbox; the owner claims inbox records and moves each update into its bounded local worker queue. The inbox item is acknowledged only after local queue admission succeeds, and is nacked if the local queue is full. Polling offsets advance only after the shared durable enqueue completes. Configure reliable shared storage and monitor its disk use: this append-only remote inbox has no global capacity limit, and `queueCapacity` constrains only the receiving node’s local queue. It is not the local spool or the worker retry/dead-letter mechanism; keep local spool paths single-process and understand their separate durability/recovery behavior.

## Application store and authorization

`NativeBotOptions.store` or the final `BotRuntime` constructor arguments may inject an application-owned `ExternalStore` into handler context as `ctx.store`. Pass `ctx.signal` to store operations that accept an `AbortSignal`. The runtime does not close injected stores by default; set `closeStoreOnStop: true` for `NativeBotOptions` or the corresponding final constructor flag only when the runtime owns that resource. The exported `ACL` and `createAclMiddleware` provide application-level capability checks with bounded audit snapshots and optional append-only audit files; configure grants/principal resolution in application code. Audit-file write errors deny the checked capability. These APIs do not infer Telegram authorization policy or replace daemon-level source-block permissions.
