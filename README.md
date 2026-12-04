# lazygram

Lazygram for TypeScript (`ll-ts`) is a TypeScript-native Telegram bot framework and runtime. Bot programs and examples use `.ts`. The repository and Git remote remain `ll-ts`.

## Requirements and install

Requires Node.js 20+. Install dependencies and build from this repository:

```sh
npm ci
npm run build
```

External libraries use the ordinary Node.js/TypeScript package workflow: declare a package in the bot application’s own `dependencies` or `devDependencies`, install it through that application’s package manager, then import it from `.ts` source using its documented ESM or CommonJS entrypoint. TypeScript compilation and Node module resolution handle those imports; `ll-ts` does not bridge to another language or auto-install packages. For example, an application that chooses Zod can import `z` from "zod" after declaring it in its own manifest.

## Quick start

Create a TypeScript source entrypoint that builds and exports a bot:

```ts
import { createBot } from "lazygram";

const bot = createBot();
bot.route("/start", (ctx) => ctx.send("Welcome to lazygram!"));
bot.route("hello", (ctx) => ctx.send("Hello back"));
bot.route("callback_query", (ctx) =>
  ctx.answerCallbackQuery({ text: "Received" }),
);

export default bot;
```

Set `TELEGRAM_BOT_TOKEN` and any `LL_TS_*` runtime variables, then launch the file with `ll-ts ./examples/bot.ts`. The launcher compiles the source, starts the exported bot, and calls its `stop()` method on `SIGINT` or `SIGTERM`. Export the bot as the default export or as a named `bot` export; it must provide `start()` and may provide `stop()`. Do not call `start()` in a source entrypoint launched this way. The launcher still injects the framework at `globalThis.lazygram` for zero-import source files. The `createBot` API and its lifecycle methods remain available for programs that manage startup themselves. See API.md and deployment.md.

### Run shortest syntax from one `.ts` file

The CLI also recognizes a raw shortest-syntax DSL source stored directly in a `.ts` file. Use the ordinary runner command:

```sh
TELEGRAM_BOT_TOKEN=... ll-ts ./examples/main.ts
```

The repository's main.ts and bot.ts are independent DSL examples. JSON and TOML runtime config files can be selected with `ll-ts ./examples/main.ts --config ./config.json` or `--config ./config.toml`; TOML accepts the TypeScript `RuntimeConfig` names as well as the supported subset of Go-style config sections/fields, which are mapped into TypeScript settings. Daemon-only runner, bridge, Lua policy, and cluster settings are not mapped. Shortest syntax is host-language-only: embedded native-language blocks and `language:name` route targets are rejected; use ordinary TypeScript runtime code for branching and extensions. Schema requests are bounded, timeout-controlled, validated, and never cached to a local file. CLI shortest-syntax startup installs the remote catalog before parsing routes; library callers should pass a validated schema or method list when they need shortest-syntax API metadata.

See shortest-syntax.ts for canonical routes, payload/event actions, positional API values, modifiers, keyboard and media shorthand, JSON, and sequences.

See Shortest-Syntax.md for the complete source syntax, supported actions, runtime behavior, and explicit differences from the Go/Rust lazygram implementation.

Run that example with:

```sh
TELEGRAM_BOT_TOKEN=... ll-ts ./examples/shortest-syntax.ts
```

`route("/start", handler)` matches the exact command payload. `route("text", handler)` matches any ordinary non-command message; another plain string matches that exact non-command text. Known Telegram update names route directly to events, with `event:payload` filters such as `callback_query:yes`. Existing `command`/`onCommand`/`on_command`, `text`/`onText`/`on_text`, and `on`/`event`/`onEvent` APIs remain supported. See the API.md for event names, payloads, modifiers, placeholders, and upload rules.

Native `route()` rejects empty route patterns and empty event-payload filters; `on()` rejects event names outside the supported Telegram update-name list at registration time. This is fail-fast registration validation, not validation of arbitrary handler logic or the full Telegram update schema.

## Telegram API and update data

Use `ctx.send(text)` or `ctx.reply(text)` for a concise current-chat reply. Method-free action shortcuts include `ctx.call("photo", media, caption)`, `ctx.call("location", latitude, longitude)`, `ctx.call("poll", question, options)`, `ctx.call("reply", text)`, and `ctx.call("album", items)`. All Telegram Bot API methods remain available through `ctx.api.call(method, namedParams)`, including media, edits, polls, inline keyboards, forwarding, copying, and multi-action handlers. Context action helpers expand update placeholders in outgoing values once. `ctx.update` exposes the original decoded Telegram update; event handlers can inspect its event-specific payload. Use ordinary TypeScript control flow and functions for conditions, payload matching, reusable handlers, and sequences.

```ts
bot.route("/photo", async (ctx) => {
  const message = ctx.update.message as { chat: { id: number } };
  await ctx.api.call("sendPhoto", {
    chat_id: message.chat.id,
    photo: "https://example.com/photo.jpg",
    caption: "A photo",
  });
});
```

TypeScript itself supplies routing composition, branching, and extension mechanisms. See shortest-syntax.ts and echo.ts.

## Runtime capabilities

The TypeScript runtime includes webhook and long-polling update ingestion, bounded worker queueing, durable spool/replay and dead-letter paths, optional TLS client certificates, lifecycle hooks, and health/readiness/Prometheus metrics endpoints. Queue retry policy is configurable through `maxRetries` (8 by default) and `retryBaseDelayMs` (250 ms by default), with exponentially increasing delays capped at six doubling steps; configuration can also come from `LL_TS_MAX_RETRIES` and `LL_TS_RETRY_BASE_DELAY_MS`. `deadLetterMaxBytes` or `LL_TS_DLQ_MAX_BYTES` bounds the on-disk dead-letter file, with zero or omission meaning unlimited; if an append would exceed the cap or fail, the handler is not rerun while the runtime retries the DLQ append; pending state is durable when a spool is configured and otherwise remains in memory. The operator must make room in the DLQ file for pending writes to complete. This worker policy does not retry Telegram API 429 responses. TLS certificate/key reload is opt-in using `tls.reloadIntervalMs` (100–3,600,000 ms); omitted or zero disables it. The runtime polls file modification times and installs a new secure context when a changed pair loads successfully. A failed stat/load retains the currently active context and retries on a later poll. Because reload uses interval polling, rotation may be delayed until the next interval. Outbound Telegram API calls are paced FIFO at 30 requests per second by default; set `telegramRequestsPerSecond` in runtime configuration or `LL_TS_TELEGRAM_REQUESTS_PER_SECOND` to change the per-process rate. This is client-side pacing only and does not implement distributed quotas or automatically retry Telegram 429 responses. `BotRuntime` accepts an optional TypeScript-native `UpdateMiddleware` as its fourth argument after lifecycle hooks. `createUpdatePipeline` composes transform, authorization, fixed-window per-key rate limiting, and feature-gating stages before dispatch; transformations preserve the Telegram `update_id`, and rate-limit state is process-local/in-memory. Middleware may also allow or deny an update and attach up to 16 diagnostic tags (each truncated to 64 characters), exposed to the handler as `ctx.middlewareTags`. Middleware exceptions follow the normal queue retry/dead-letter path; a denied update is acknowledged without calling the handler. This is a native admission hook, not a replacement for webhook validation, TLS, queue limits, distributed rate limiting, or application-specific security policy. Configure runtime settings in TypeScript or environment via `configFromEnv`; `loadConfig()` accepts JSON and TOML files. Keep bot tokens, TLS keys, and webhook secrets outside source control. JSON used in Telegram request/response serialization and JSON literal values in the DSL are protocol/grammar representations, not framework-owned configuration files. See [the non-language conformance matrix](docs/conformance.md) for implemented behavior and known implementation limits.

## Validate and run

Task orchestration is provided by `package.json` and the TypeScript compiler/Node runtime; no Makefile or shell task runner is used:

```sh
npm ci
npm run check       # build + Node test suite
npm run build
TELEGRAM_BOT_TOKEN=... npm start --  # default config-driven echo bot
ll-ts ./examples/main.ts     # exported source bot; CLI owns start and shutdown
```

`npm run main` and `npm run bot` launch the repository's standalone `examples/main.ts` and `examples/bot.ts` examples through the CLI. For direct programmatic use rather than a CLI source entrypoint, call `await bot.start()` and stop it with `await bot.stop()` yourself.

## Repository identity

Product name: **lazygram**. Repository name and remote: **ll-ts** / `https://github.com/ll-tg/ll-ts.git`.
