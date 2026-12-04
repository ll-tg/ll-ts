# lazygram shortest syntax in TypeScript source files

`ll-ts` accepts lazygram's canonical shortest bot syntax directly in a `.ts` file. It parses recognized DSL source instead of transpiling it, so a route-only bot needs no imports, `.lz` companion, generated helper, export, or explicit `start()` call. This TypeScript syntax does not support native-language blocks or language route targets; use ordinary TypeScript for custom logic:

```ts
/start "Welcome"
text "You wrote: {text}"
callback_query "Received" alert
inline_query []
```

Run it with the target language's native extension and the normal runner:

```sh
TELEGRAM_BOT_TOKEN=... ll-ts ./examples/bot.ts
```

The CLI starts the runtime and shuts it down on `SIGINT`/`SIGTERM`. Use `--config ./config.json` or `--config ./config.toml` instead of environment configuration when desired; TOML accepts the TypeScript `RuntimeConfig` names and a documented subset of canonical Go config sections/fields, while daemon-only settings are not mapped. The implementation and examples live in `src/shortest.ts`, `examples/shortest-syntax.ts`, `examples/main.ts`, and `examples/bot.ts`.

This file format implements shortest routes, method-free Telegram API actions, event/payload routing, inline response forms, placeholders, compact JSON/media/keyboard syntax, and sequences. The route-only `.ts` entrypoint is detected and started automatically; it needs no imports, export, or handwritten runner code. The native API now rejects empty `route()` patterns, empty `event:payload` filters, and unsupported event names passed to `on()` at registration; this is not comprehensive update or handler validation. It intentionally does not implement lazygram's `@language name { ... }` blocks, `language:name` route targets, or daemon-side Lua policy files. Use ordinary TypeScript for custom logic and extensions; dependencies follow normal Node package declaration/import/build resolution, without cross-language bridging or automatic package installation. The native TypeScript API remains available for imports, branching, reusable functions, and programmatic lifecycle control. Unlike `.lz`, these DSL lines are raw source, not valid TypeScript expressions for use inside a larger TypeScript module.

JSON is still used at Telegram's required HTTP boundary and for JSON shorthand in the source grammar. Durable queue and action-progress state use versioned, framed binary files, not JSONL/JSON persistence. Consequently, full internal or internet-wide JSON-zero operation is not feasible without replacing the Telegram wire protocol; JSON shorthand in the DSL is an input syntax, not a promise of JSON-free transport.

## Routes and replies

A route is one token followed by an inline quoted response, a method-free API action with positional values, or a supported event response:

```ts
/ask "Hello"
/say "He said \"hello\""
/long "First line\nSecond line"
text "You wrote: {text}"
```

Slash routes match the entire message payload exactly. `text` matches ordinary non-command text. Other plain patterns match exact non-command text. `{text}` and other documented placeholders are expanded at runtime. Quoted strings accept escapes and can span lines. `//` and `#` start whole-line comments.

Route patterns are exact; there is no regex/glob or compound predicate grammar in shortest syntax. For richer matching use TypeScript `route`, `text`, and `on` APIs.

## Telegram events and payload filters

Telegram update names are written directly (not `event:` prefixed):

```text
message, edited_message, channel_post, edited_channel_post,
business_message, edited_business_message, callback_query,
inline_query, chosen_inline_result, shipping_query, pre_checkout_query,
my_chat_member, chat_member, chat_join_request, poll, poll_answer,
message_reaction, message_reaction_count, chat_boost, removed_chat_boost,
business_connection, purchased_paid_media, deleted_business_messages,
guest_message, widget_query, shared_widget_query, managed_bot,
subscription, stopped_message_generation
```

An event name matches any payload for that update. Add `:<payload>` for exact matching against a bounded set of common scalar fields (`data`, `query`, `id`, `invoice_payload`, `text`, `poll_id`, `user_id`, `chat_id`, `message_id`):

```ts
shipping_query "Shipping query received"
poll_answer "Poll answer received"
callback_query:yes "Received" alert
```

`text` is ordinary message text, not callback data or slash commands. Use `ctx.update` in TypeScript for richer event-specific inspection.

## Telegram API action routes

The CLI fetches the authoritative `api.min.json` from `ll-tg/api` at DSL startup, validates its Bot API version and bounded method/field metadata in memory, and derives the route catalog, positional argument mapping, requiredness, primitive-type checks, and runtime field metadata from that response. It never writes or caches the schema. A failed or malformed fetch fails startup closed rather than silently using stale routes. Synchronous library callers of `parseShortestSyntax`/`createShortestBot` may pass `methods` or a validated `schema`; callers that omit method metadata must use explicit TypeScript API parameter objects rather than relying on a bundled snapshot.

```ts
/start "Replying in chat {chat_id}: {text}"
/photo "Photo" https://example.com/photo.jpg
/document "Manual" ./assets/manual.pdf
/location 16.8409 96.1735
/help "Help" HTML mute
/pin "Hello" HTML mute pin
/edit "Updated" 12345 7
/poll "Tea?" [Yes, No]
/updates
/reply "Reply to the incoming message"
/forward
/copy
/album [photo:https://example.com/a.jpg, video:BAACAg]
/welcome "Welcome" | photo:https://example.com/a.jpg "A photo"
/webhook https://example.com/hook
/off
/send "Choose" [Yes:yes]
/ban 67890
/count 12345
```

`/location` takes latitude then longitude. The canonical media-caption order is caption first then media (`/photo "Photo" URL`); media-first/caption-second is rejected. Bare atoms, numbers, booleans, URLs, local paths, and JSON arrays/objects are accepted. Quote values containing spaces or commas. Simple poll labels in `[Yes, No]` are serialized as Telegram string options.

On `/send`, `[Label:callback, ...]` creates a one-row inline keyboard. Quote labels/data containing spaces or commas; use a JSON `reply_markup` object for more complex layouts. `callback_query "text" [alert]` answers a callback; `inline_query [results]` answers an inline query and accepts an array of 0–50 results.

For direct quoted replies and `/send`, bare modifiers may be used in any order: `HTML`, `MARKDOWN`, `MARKDOWNV2`, `mute`/`silent`/`quiet`, `unmute`/`notify`, and `pin` where applicable. Pinning sends first, then pins the returned message; `mute` also suppresses the pin notification. `/reply`, `/forward`, and `/copy` use the triggering message context. Edit takes updated text plus chat/message identifiers in either order for positive numeric IDs; an opaque second value is treated as an inline-message ID.

A sequence uses `|`: the first quoted segment sends a message and later segments accept `photo`, `video`, `audio`, or `document`, optionally followed by a caption. API calls execute in order and stop on the first error. Albums have 2–10 entries: photos and videos may mix; audio and document groups must each be homogeneous. Remote URLs and Telegram file IDs work; local paths are multipart uploads subject to the safe file-root rules below.

The parser checks routes and inferred parameters against the schema index selected for that invocation. Unknown routes, malformed values, excess positional values, missing required arguments, duplicate routes, and unclosed strings/nested values are errors with source-line diagnostics. API-method wrappers, `name=value` arguments, legacy `event:` prefixes, and legacy `>`/`=>` separators are not shortest syntax. Upstream schema types describe parameter shapes but not every conditional Bot API semantic rule; `src/semantics.ts` enforces the deterministic subset documented by its tests.

## Placeholders and file uploads

The runtime expands bounded placeholders once in outgoing values:

```ts
/start "Hello {text} in {chat_id}"
```

Available fields include `{text}`, `{chat_id}`, `{callback_query_id}`, `{inline_query_id}`, `{shipping_query_id}`, `{pre_checkout_query_id}`, `{event_id}`, `{update_id}`, `{user_id}`, `{message_id}`, `{data}`, `{query}`, and `{invoice_payload}` when present. Event objects with an `id` may expose a type-specific form such as `{poll_id}`. Bounded dotted paths such as `{message.from.id}` are also supported when each own-property segment exists and resolves to a scalar. Prototype-related path segments, missing fields, non-scalar leaves, and paths deeper than six segments are rejected. Inserted user text is not recursively scanned.

Set `LL_TS_FILE_ROOT` or `RuntimeConfig.fileRoot` to enable local uploads. Absolute paths, traversal, symlink escapes, non-regular files, and files larger than 16 MiB are rejected. A bare local path is never unrestricted filesystem access.

## Complete example

See [`examples/shortest-syntax.ts`](../examples/shortest-syntax.ts) for a compile-tested `.ts`-extension bot using routes, event responses, positional API values, modifiers, keyboard/media shorthand, JSON, and action sequences. Run it with:

```sh
TELEGRAM_BOT_TOKEN=... ll-ts ./examples/shortest-syntax.ts
```

For a native TypeScript entrypoint with explicit bot construction, the CLI also supports exported bots and injects the framework namespace at `globalThis.lazygram`; it automatically calls the exported bot's `start()` and manages signal shutdown. See [`README.md`](../README.md) and [`API.md`](API.md).
