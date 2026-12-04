# lazygram TypeScript API

The TypeScript port uses native TypeScript bot programs; no `.lz` source file or DSL parser is required. `createBot()` builds a high-level router while `BotRuntime`, `TelegramClient`, and `DurableQueue` remain available for lower-level control.

## Shortest route and send

```ts
import { createBot } from "lazygram";

const bot = createBot();
bot.route("/start", (ctx) => ctx.send("Welcome"));
bot.route("text", (ctx) => ctx.reply("You wrote: {text}"));
bot.route("callback_query:yes", (ctx) =>
  ctx.call("callback_query", "Received", "alert"),
);
bot.route("inline_query", (ctx) => ctx.call("inline_query", []));

export default bot;
```

A source entrypoint launched as `ll-ts ./examples/main.ts` or `ll-ts ./examples/bot.ts` exports the configured bot instead of calling `start()` in the file. The launcher accepts a default export or a named `bot` export, calls `start()`, and calls `stop()` on `SIGINT` or `SIGTERM`. A source entrypoint may use the injected `globalThis.lazygram` API without imports. This launcher convention does not change the library lifecycle API: applications managing startup themselves can still call `await bot.start()` and `await bot.stop()`.

`route("/start", handler)` matches the entire incoming message payload exactly; `/start extra` does not match. `route("text", handler)` matches any ordinary non-command message. Another plain string, such as `route("hello", handler)`, matches that exact non-command text. A Telegram update name matches that event; use `event:payload` for a payload filter such as `callback_query:yes`. The supported update names are `message`, `edited_message`, `channel_post`, `edited_channel_post`, `business_message`, `edited_business_message`, `callback_query`, `inline_query`, `chosen_inline_result`, `shipping_query`, `pre_checkout_query`, `my_chat_member`, `chat_member`, `chat_join_request`, `poll`, `poll_answer`, `message_reaction`, `message_reaction_count`, `chat_boost`, `removed_chat_boost`, `business_connection`, `purchased_paid_media`, `deleted_business_messages`, `guest_message`, `widget_query`, `shared_widget_query`, `managed_bot`, `subscription`, and `stopped_message_generation`. Event payload matching checks a bounded set of common scalar fields. Routes run in registration order, and only the first match runs. Legacy `.command`, `.text`, and `.on(event, handler)` methods remain available; legacy command registration retains its token-oriented behavior, while text matchers also accept a `RegExp` or predicate `(text, update) => boolean` and do not match slash-command messages.

## Native API actions

Inbound routes and outbound API actions are separate. The shortest outbound TypeScript spelling uses `ctx.call(action, ...values)`, where common method-free action names are `send`, `photo`, `document`, `video`, `audio`, `location`, `poll`, `edit`, `updates`, `reply`, `forward`, `copy`, `album`, `webhook`, `off`, `ban`, and `count`:

```ts
bot.route("/photo", (ctx) =>
  ctx.call("photo", "./assets/photo.jpg", "A caption"),
);
bot.route("/where", (ctx) => ctx.call("location", 16.8409, 96.1735));
bot.route("/poll", (ctx) => ctx.call("poll", "Tea?", ["Yes", "No"]));
bot.route("/choose", (ctx) =>
  ctx.send("Choose", [
    ["Yes", "yes"],
    ["No", "no"],
  ]),
);
```

Common positional profiles infer the current chat for send/media/location/poll/ban actions. Location values are latitude first, longitude second. Media values use one canonical order: media first, optional caption second; caption-first/path-second calls are not accepted. Edit takes updated text and chat/message IDs in either numeric order; an opaque second value is treated as an inline-message ID. `ctx.call("reply", text)` replies to the triggering message; in shortest syntax, `/reply "text" pin mute` sends the threaded reply and then pins it with the same notification setting. `ctx.forward()` and `ctx.copy()` act on the incoming message in the current chat. `ctx.call("album", items)` and `ctx.sendAlbum(items)` support photo, video, audio, and document media-group items; Telegram requires 2–10 items and permits photo/video mixing but homogeneous audio or document groups. For the canonical text-plus-media sequence, ordinary TypeScript is the shortest native form: `await ctx.send("Welcome"); await ctx.call("photo", url, "A photo");`; calls run in order and errors stop subsequent calls.

`ctx.send(text, options?)`, `ctx.reply(text, options?)`, `ctx.sendMessage`, and `ctx.send_message` are equivalent current-chat text helpers. Inline-keyboard tuples passed as the second argument create a one-row keyboard; for other layouts use Telegram's `reply_markup` object. Bare modifier words are case-insensitive and order-independent: `HTML`, `MARKDOWN`, and `MARKDOWNV2` select parse mode; `mute`/`silent`/`quiet` disable notifications; `unmute`/`notify` re-enable them; `pin` pins the returned message after sending. For example, `ctx.send("Hello", ["pin", "mute", "HTML"])` sends, then pins with a muted notification.

`ctx.call("callback_query", text, "alert")` answers the current callback query; `ctx.call("inline_query", results)` answers the current inline query. The equivalent typed helpers are `ctx.answerCallbackQuery(params?)` and `ctx.answerInlineQuery(results, extra?)`. `ctx.call("webhook", url)` configures a webhook; `ctx.call("off")` deletes one. Neither action changes this process's polling/webhook ingestion mode. `ctx.call("updates")` retrieves updates. Canonical `poll` means send a poll; use `updates` for the older poll/getUpdates alias. This naming conflict is resolved in favor of canonical shortest-syntax behavior.

For any Telegram method, `ctx.api.call(method, namedParams)` remains available:

```ts
await ctx.api.call("sendPhoto", { chat_id, photo: url, caption: "Photo" });
await ctx.api.call("sendPoll", {
  chat_id,
  question: "Tea?",
  options: ["Green", "Black"],
});
await ctx.api.call("forwardMessage", { chat_id, from_chat_id, message_id });
```

The authoritative Telegram schema is fetched in memory from `https://raw.githubusercontent.com/ll-tg/api/main/api.min.json` by the CLI before shortest-syntax startup. The response is bounded, timeout-controlled, validated, and never written as a local JSON snapshot. This supplies positional parameter order for every API method, so `ctx.call(method, ...values)` supports long-tail methods without switching to named parameters. Library callers that need shortest-syntax metadata can call `fetchSchema()` and pass `schemaMethods(schema)` (or provide an explicit method list); callers that do not need shorthand can use the native named API directly. Common profiles still provide canonical ergonomic behavior: current-chat inference, media/caption ordering, modifiers, and edit-ID inference. Use `ctx.api.call(method, namedParams)` when you need sparse optional arguments or a parameter shape that is clearer by name.

## Placeholders, uploads, and update data

Context send/action helpers expand bounded placeholders in outgoing scalar parameter values once, so `ctx.reply("You wrote {text} in chat {chat_id}")` is idiomatic. Available placeholders include `{text}`, `{chat_id}`, `{callback_query_id}`, `{inline_query_id}`, `{shipping_query_id}`, `{pre_checkout_query_id}`, `{event_id}`, `{update_id}`, `{user_id}`, `{message_id}`, `{data}`, `{query}`, and `{invoice_payload}` when present. Event objects with an `id` also expose an event-specific placeholder such as `{poll_id}`. An absent placeholder throws an error. Inserted text is not recursively scanned. `expandPlaceholders(template, update)` is available for ordinary TypeScript expressions; the original update is available as `ctx.update` for richer inspection.

Set `LL_TS_FILE_ROOT` or `RuntimeConfig.fileRoot` to enable local multipart media uploads. Relative media paths are confined to this configured root. Absolute paths, traversal, symlink escapes, non-regular files, and files larger than 16 MiB are rejected. Single-media and album local-file uploads are supported. Without a configured root, the transport does not open local files.

## Schema, lower-level runtime, and lifecycle

`TelegramClient.call(method, params)` keeps the default JSON POST behavior. For Telegram-compatible alternatives, `callForm(method, params)` sends URL-encoded POST form data (and uses multipart form data for local uploads), while `callGet(method, params)` serializes values into a GET query string. Arrays and objects are JSON-encoded as individual field values. All three share local upload safeguards where applicable, do not auto-retry, and preserve `TelegramApiError` error-code, `retryAfterSeconds`, and migration metadata.

`callChecked(method, params)` validates against `currentApiMethods()` before dispatch: the catalog must have been installed with `installApiSchema(schema)` or loaded by the CLI, otherwise the call fails explicitly. It checks known method/parameter names, required values, and basic primitive/array/object types described by the schema; it is not a full recursive Telegram object validator. `fetchSchema()` is explicit for library users and is not automatically attached to a new client.

`createBot({ config, hooks })` accepts an explicit `RuntimeConfig` and lifecycle hooks. `await bot.start()` and `await bot.stop()` are for programmatic lifecycle control; a CLI-launched entrypoint should only export its bot. `bot.every(everyMs, run)` registers periodic work on a native bot, while direct runtime users can call `runtime.schedule({ everyMs, run })` before `start()`. The runtime owns the process-local `IntervalScheduler`, starts it with the runtime and awaits active callbacks during shutdown; callbacks first run after one interval, do not overlap with themselves, receive an `AbortSignal`, and callback errors are isolated. The exported `IntervalScheduler` remains available for standalone use. This is not the canonical daemon's configured scheduler or a distributed task service. `createUpdatePipeline(options)` composes optional transform, authorization, fixed-window per-key rate-limit, and feature-gate stages in that order. Transformations must preserve `update_id`; transformed updates are passed to the handler while the durable original remains the queue identity. A rejected authorization, rate, or feature check acknowledges the update without calling the handler. Rate buckets are process-local and in-memory, not shared or durable. The optional `UpdateMiddleware` remains available directly: return `false` or `{ allow: false }` to deny; missing decisions and `void` allow. Return `{ tags: [...] }` to expose up to 16 tags, truncated to 64 characters each, on the handler's per-update `ctx.middlewareTags`. Middleware errors use the existing retry/dead-letter path. These are native TypeScript hooks, not automatic route-policy discovery, distributed rate limiting, rich-message rendering, or Lua policy integration. Runtime capabilities include webhook or long polling, bounded workers, durable queue spool/replay and dead letters, optional TLS, lifecycle hooks, and health/readiness/metrics endpoints. `configFromEnv()` loads runtime environment settings, including `LL_TS_FILE_ROOT`; the framework does not provide Go/Rust daemon integration.
