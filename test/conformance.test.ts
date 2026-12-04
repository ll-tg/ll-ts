import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseShortestSyntax, ShortestSyntaxError } from "../src/shortest.js";
import {
  DEFAULT_SCHEMA_URL,
  fetchSchema,
  indexMethods,
  validateSchema,
  installApiSchema,
  type ApiMethod,
} from "../src/schema.js";
import {
  expandPlaceholders,
  expandApiPlaceholders,
  inferModifiers,
  mediaGroup,
  pollOptions,
} from "../src/helpers.js";
import { validateSemantics } from "../src/semantics.js";
import { configFromEnv, validateRuntimeConfig } from "../src/config.js";
import { RequestRateLimiter } from "../src/rate-limit.js";
import {
  createPolicyDecisionApi,
  createUpdatePipeline,
} from "../src/middleware.js";
import { DurableQueue } from "../src/queue.js";
import { encodeFrame } from "../src/persistence.js";
import { NativeBot } from "../src/dsl.js";
import {
  TelegramClient,
  TelegramApiError,
  normalizeTelegramCompatibility,
} from "../src/telegram.js";

test("Telegram request limiter spaces concurrent calls in FIFO order", async () => {
  let now = 0;
  const sleeps: number[] = [];
  const limiter = new RequestRateLimiter(
    1000 / 30,
    () => now,
    async (milliseconds) => {
      sleeps.push(milliseconds);
      now += milliseconds;
    },
  );

  await Promise.all([limiter.wait(), limiter.wait(), limiter.wait()]);

  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((value) => Math.abs(value - 1000 / 30) < 1e-9));
});

test("runtime configuration defaults and validates Telegram request pacing", () => {
  assert.equal(configFromEnv({}).telegramRequestsPerSecond, 30);
  assert.equal(
    configFromEnv({ LL_TS_TELEGRAM_REQUESTS_PER_SECOND: "12.5" })
      .telegramRequestsPerSecond,
    12.5,
  );
  assert.throws(
    () =>
      validateRuntimeConfig(
        configFromEnv({ LL_TS_TELEGRAM_REQUESTS_PER_SECOND: "0" }),
      ),
    /telegramRequestsPerSecond/,
  );
});

const methods: ApiMethod[] = [
  {
    name: "sendMessage",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "text", required: true, types: ["String"] },
      { name: "parse_mode", required: false, types: ["String"] },
      { name: "disable_notification", required: false, types: ["Boolean"] },
      { name: "entities", required: false, types: ["Array of MessageEntity"] },
      {
        name: "reply_markup",
        required: false,
        types: ["InlineKeyboardMarkup"],
      },
    ],
  },
  {
    name: "sendPhoto",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "photo", required: true, types: ["InputFile", "String"] },
      { name: "caption", required: false, types: ["String"] },
    ],
  },
  {
    name: "sendLocation",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "latitude", required: true, types: ["Float"] },
      { name: "longitude", required: true, types: ["Float"] },
    ],
  },
  {
    name: "sendPoll",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "question", required: true, types: ["String"] },
      { name: "options", required: true, types: ["Array of InputPollOption"] },
      { name: "question_parse_mode", required: false, types: ["String"] },
      { name: "disable_notification", required: false, types: ["Boolean"] },
    ],
  },
  {
    name: "answerCallbackQuery",
    parameters: [
      { name: "callback_query_id", required: true, types: ["String"] },
      { name: "text", required: false, types: ["String"] },
      { name: "show_alert", required: false, types: ["Boolean"] },
    ],
  },
  {
    name: "answerInlineQuery",
    parameters: [
      { name: "inline_query_id", required: true, types: ["String"] },
      {
        name: "results",
        required: true,
        types: ["Array of InlineQueryResult"],
      },
    ],
  },
  {
    name: "pinChatMessage",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "message_id", required: true, types: ["Integer"] },
    ],
  },
  {
    name: "editMessageText",
    parameters: [
      { name: "chat_id", required: false, types: ["Integer", "String"] },
      { name: "message_id", required: false, types: ["Integer"] },
      { name: "inline_message_id", required: false, types: ["String"] },
      { name: "text", required: true, types: ["String"] },
    ],
  },
  { name: "getUpdates", parameters: [] },
];

const contextRoutes: ApiMethod[] = [
  {
    name: "forwardMessage",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "from_chat_id", required: true, types: ["Integer", "String"] },
      { name: "message_id", required: true, types: ["Integer"] },
    ],
  },
  {
    name: "copyMessage",
    parameters: [
      { name: "chat_id", required: true, types: ["Integer", "String"] },
      { name: "from_chat_id", required: true, types: ["Integer", "String"] },
      { name: "message_id", required: true, types: ["Integer"] },
    ],
  },
];

function invalid(source: string): ShortestSyntaxError {
  assert.throws(
    () => parseShortestSyntax(source, methods),
    (error: unknown) => {
      assert.ok(error instanceof ShortestSyntaxError);
      return true;
    },
  );
  try {
    parseShortestSyntax(source, methods);
  } catch (error) {
    return error as ShortestSyntaxError;
  }
  throw new Error("expected parser failure");
}

test("shortest syntax preserves method-free routes and positional forms", () => {
  const program = parseShortestSyntax(
    [
      '/start "Hello" HTML mute',
      '/photo "Caption" https://example.com/a.jpg',
      "/location 16.8409 96.1735",
      '/poll "Tea?" [Yes, No]',
      'callback_query "Received" alert',
      "inline_query []",
      '/welcome "Hi" | photo:https://example.com/a.jpg "A"',
    ].join("\n"),
    methods,
  );
  assert.equal(program.routes.length, 7);
  assert.deepEqual(program.routes[0]?.action, {
    kind: "reply",
    text: "Hello",
    modifiers: { parse_mode: "HTML", disable_notification: true },
    pin: false,
  });
  assert.deepEqual(program.routes[1]?.action, {
    kind: "api",
    call: {
      method: "sendPhoto",
      params: { photo: "https://example.com/a.jpg", caption: "Caption" },
    },
  });
  assert.deepEqual(program.routes[4]?.action, {
    kind: "api",
    call: {
      method: "answerCallbackQuery",
      params: {
        callback_query_id: "{callback_query_id}",
        text: "Received",
        show_alert: true,
      },
    },
  });
  assert.equal(program.routes[5]?.action.kind, "api");
  assert.equal(program.routes[6]?.action.kind, "sequence");
});

test("poll modifiers map to question-specific formatting and notification fields", () => {
  const program = parseShortestSyntax(
    '/poll "Tea?" [Yes, No] MarkdownV2 quiet',
    methods,
  );
  assert.deepEqual(program.routes[0]?.action, {
    kind: "api",
    call: {
      method: "sendPoll",
      params: {
        question: "Tea?",
        options: ["Yes", "No"],
        question_parse_mode: "MarkdownV2",
        disable_notification: true,
      },
    },
  });
  const notify = parseShortestSyntax('/poll "Tea?" [Yes, No] notify', methods);
  assert.equal(
    notify.routes[0]?.action.kind === "api" &&
      notify.routes[0].action.call.params.disable_notification,
    false,
  );
});

test("/send accepts boolean notification values, JSON markup, and entities", () => {
  const markup = parseShortestSyntax(
    '/send "Choose" {"inline_keyboard":[[{"text":"Yes","callback_data":"yes"}]]} true',
    methods,
  );
  assert.deepEqual(markup.routes[0]?.action, {
    kind: "api",
    call: {
      method: "sendMessage",
      params: {
        text: "Choose",
        reply_markup: {
          inline_keyboard: [[{ text: "Yes", callback_data: "yes" }]],
        },
        disable_notification: true,
      },
    },
  });
  const notify = parseShortestSyntax('/send "Hello" false', methods);
  assert.equal(
    notify.routes[0]?.action.kind === "api" &&
      notify.routes[0].action.call.params.disable_notification,
    false,
  );
  const entities = parseShortestSyntax(
    '/send "Hello" [{"type":"bold","offset":0,"length":5}]',
    methods,
  );
  assert.deepEqual(
    entities.routes[0]?.action.kind === "api" &&
      entities.routes[0].action.call.params.entities,
    [{ type: "bold", offset: 0, length: 5 }],
  );
});

test("forward and copy retain contextual defaults and accept positional API values", () => {
  const catalog = methods.concat(contextRoutes);
  for (const [route, method] of [
    ["forward", "forwardMessage"],
    ["copy", "copyMessage"],
  ] as const) {
    const program = parseShortestSyntax(`/${route} 12345 7`, catalog);
    assert.deepEqual(program.routes[0]?.action, {
      kind: "api",
      call: { method, params: { from_chat_id: 12345, message_id: 7 } },
    });
    const contextual = parseShortestSyntax(`/${route}`, catalog);
    assert.deepEqual(
      contextual.routes[0]?.action.kind === "api" &&
        contextual.routes[0].action.call.params,
      { from_chat_id: "{chat_id}", message_id: "{message_id}" },
    );
  }
});

test("shortest syntax rejects legacy wrappers, names, malformed and invalid values", () => {
  assert.match(invalid('event:message "bad"').message, /event:/);
  assert.match(
    invalid("/location latitude=1 longitude=2").message,
    /named API/,
  );
  assert.match(
    invalid('/photo https://example.com/a.jpg "caption"').message,
    /caption-first/,
  );
  assert.match(
    invalid('/poll "Tea?"').message,
    /missing required parameter options/,
  );
  assert.match(invalid("@lua bot { print(1) }").message, /native language/);
  assert.match(invalid("/unknown").message, /unknown API route/);
});

test("shortest aliases, pin sequence, edit targets, albums and JSON are deterministic", () => {
  const program = parseShortestSyntax(
    [
      '/send "Choose" [Yes:yes] pin',
      '/edit "Updated" 12345 7',
      "/album [photo:https://example.com/a.jpg, video:BAACAg]",
    ].join("\n"),
    methods.concat([
      {
        name: "sendMediaGroup",
        parameters: [
          { name: "chat_id", required: true, types: ["Integer"] },
          { name: "media", required: true, types: ["Array of InputMedia"] },
        ],
      },
    ]),
  );
  assert.equal(program.routes[0]?.action.kind, "sequence");
  assert.deepEqual(program.routes[1]?.action, {
    kind: "api",
    call: {
      method: "editMessageText",
      params: { text: "Updated", chat_id: 12345, message_id: 7 },
    },
  });
  assert.equal(program.routes[2]?.action.kind, "api");
  const inline = parseShortestSyntax('/edit "Inline" opaque-id', methods);
  assert.deepEqual(inline.routes[0]?.action, {
    kind: "api",
    call: {
      method: "editMessageText",
      params: { text: "Inline", inline_message_id: "opaque-id" },
    },
  });
  const negativeChat = parseShortestSyntax(
    '/edit "Group update" -1001234567890 7',
    methods,
  );
  assert.deepEqual(negativeChat.routes[0]?.action, {
    kind: "api",
    call: {
      method: "editMessageText",
      params: {
        text: "Group update",
        chat_id: -1001234567890,
        message_id: 7,
      },
    },
  });
  const reversedUsername = parseShortestSyntax(
    '/edit "Named chat update" 7 @example_chat',
    methods,
  );
  assert.deepEqual(reversedUsername.routes[0]?.action, {
    kind: "api",
    call: {
      method: "editMessageText",
      params: {
        text: "Named chat update",
        chat_id: "@example_chat",
        message_id: 7,
      },
    },
  });
  assert.match(
    invalid('/edit "Invalid IDs" -7 -2').message,
    /positive message_id/,
  );
});

test("placeholder expansion is one-pass and bounded", () => {
  const update = {
    update_id: 4,
    message: {
      message_id: 9,
      text: "{chat_id}",
      chat: { id: -10 },
      from: { id: 7 },
    },
  };
  assert.equal(
    expandPlaceholders(
      "{text}|{chat_id}|{message_id}|{user_id}|{update_id}",
      update,
    ),
    "{chat_id}|-10|9|7|4",
  );
  assert.deepEqual(
    expandApiPlaceholders({ text: "{text}", chat_id: "{chat_id}" }, update),
    { text: "{chat_id}", chat_id: "-10" },
  );
  assert.deepEqual(
    expandApiPlaceholders(
      {
        reply_markup: {
          inline_keyboard: [[{ text: "{text}", callback_data: "{chat_id}" }]],
        },
        items: [{ caption: "{message_id}" }],
      },
      update,
    ),
    {
      reply_markup: {
        inline_keyboard: [[{ text: "{chat_id}", callback_data: "-10" }]],
      },
      items: [{ caption: "9" }],
    },
  );
});

test("helpers and semantic validators cover modifier, media, poll and Telegram limits", () => {
  assert.deepEqual(inferModifiers(["pin", "MARKDOWNV2", "quiet"]), {
    parse_mode: "MarkdownV2",
    disable_notification: true,
    pin: true,
  });
  assert.throws(() => pollOptions(["only"]));
  assert.throws(() => mediaGroup([{ type: "photo", media: "a" }]));
  assert.throws(() => validateSemantics("sendDice", { emoji: "😀" }));
  assert.throws(() =>
    validateSemantics("sendPoll", { question: "x", options: ["x"] }),
  );
});

test("schema loading is validated in memory and indexes required fields", async () => {
  assert.equal(
    DEFAULT_SCHEMA_URL,
    "https://raw.githubusercontent.com/ll-tg/api/main/api.min.json",
  );
  const schema = {
    version: "Bot API 9.0",
    methods: {
      ping: {
        name: "ping",
        fields: [{ name: "x", required: true, types: ["String"] }],
      },
    },
  };
  validateSchema(schema);
  assert.deepEqual([...indexMethods(schema).get("ping")!.required], ["x"]);
  const loaded = await fetchSchema("https://example.test/api.min.json", {
    fetcher: async () =>
      new Response(JSON.stringify(schema), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(loaded.version, "Bot API 9.0");
  await assert.rejects(
    () => fetchSchema("http://example.com/api.min.json"),
    /HTTPS/,
  );
});

test("middleware is fail-closed and preserves update identity", async () => {
  let now = 0;
  const pipeline = createUpdatePipeline({
    now: () => now,
    rateLimit: {
      key: (update) => String(update.update_id),
      limit: 1,
      windowMs: 1000,
    },
  });
  const context = {
    api: { call: async <T>() => undefined as T },
    signal: new AbortController().signal,
  };
  assert.deepEqual(await pipeline({ update_id: 1 }, context), {
    allow: true,
    update: { update_id: 1 },
  });
  const limited = await pipeline({ update_id: 1 }, context);
  assert.equal(
    typeof limited === "object" && limited !== null ? limited.allow : limited,
    false,
  );
  now = 1001;
  const reopened = await pipeline({ update_id: 1 }, context);
  assert.equal(
    typeof reopened === "object" && reopened !== null
      ? reopened.allow
      : reopened,
    true,
  );
  const changed = createUpdatePipeline({
    transform: (update) => ({ ...update, update_id: 2 }),
  });
  const transformed = await changed({ update_id: 1 }, context);
  assert.equal(
    typeof transformed === "object" && transformed !== null
      ? transformed.allow
      : transformed,
    false,
  );
});

test("queue replay truncates an incomplete tail before later durable appends", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-queue-recovery-"));
  try {
    const spoolPath = join(directory, "queue.bin");
    const context = {
      api: { call: async <T>() => undefined as T },
      signal: new AbortController().signal,
    };
    const handler = async () => {};
    const first = new DurableQueue(4, handler, context, { spoolPath });
    assert.equal(
      await first.push({ update_id: 1, message: { text: "before crash" } }),
      true,
    );
    const interruptedEntry = encodeFrame({
      id: "interrupted-write",
      update: { update_id: 2, message: { text: "torn" } },
      attempts: 0,
    });
    await appendFile(spoolPath, interruptedEntry.subarray(0, 14));

    const recovered = new DurableQueue(4, handler, context, { spoolPath });
    await recovered.replay();
    assert.equal(recovered.stats.queueDepth, 1);
    assert.equal(
      await recovered.push({
        update_id: 3,
        message: { text: "after recovery" },
      }),
      true,
    );

    const restarted = new DurableQueue(4, handler, context, { spoolPath });
    await restarted.replay();
    assert.equal(
      restarted.stats.queueDepth,
      2,
      "the update appended after tail recovery must remain reachable on restart",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("policy decisions run in deterministic order with costed local buckets", async () => {
  let now = 0;
  const calls: string[] = [];
  const pipeline = createPolicyDecisionApi({
    now: () => now,
    transform: (update) => {
      calls.push("transform");
      return { ...update, policy_stage: "transformed" };
    },
    beforeUpdate: (update) => {
      calls.push("before_update");
      assert.equal(update.policy_stage, "transformed");
      return { allow: true, tags: ["checked"] };
    },
    authorize: (update) => {
      calls.push("authorize");
      assert.equal(update.policy_stage, "transformed");
      return true;
    },
    rate: (update) => {
      calls.push("rate");
      assert.equal(update.policy_stage, "transformed");
      return { bucket: "messages", cost: 2 };
    },
    rateBuckets: { messages: { capacity: 3, refillPerSecond: 1 } },
    featureGate: () => {
      calls.push("feature");
      return true;
    },
  });
  const context = {
    api: { call: async <T>() => undefined as T },
    signal: new AbortController().signal,
  };

  const allowed = await pipeline({ update_id: 11 }, context);
  assert.deepEqual(calls, [
    "transform",
    "before_update",
    "authorize",
    "rate",
    "feature",
  ]);
  assert.deepEqual(allowed, {
    allow: true,
    update: { update_id: 11, policy_stage: "transformed" },
    tags: ["checked"],
  });

  calls.length = 0;
  const limited = await pipeline({ update_id: 12 }, context);
  assert.deepEqual(calls, ["transform", "before_update", "authorize", "rate"]);
  assert.equal(
    typeof limited === "object" && limited !== null && limited.allow,
    false,
  );
  assert.equal(
    typeof limited === "object" && limited !== null && limited.reason,
    "rate limited",
  );

  now = 1_000;
  const refilled = await pipeline({ update_id: 13 }, context);
  assert.equal(
    typeof refilled === "object" && refilled !== null && refilled.allow,
    true,
  );
});

test("policy hooks and invalid rate decisions fail closed without running later hooks", async () => {
  const context = {
    api: { call: async <T>() => undefined as T },
    signal: new AbortController().signal,
  };
  const afterTransform = createPolicyDecisionApi({
    transform: () => {
      throw new Error("private transform detail");
    },
    beforeUpdate: () => {
      throw new Error("must not run");
    },
  });
  assert.deepEqual(await afterTransform({ update_id: 1 }, context), {
    allow: false,
    reason: "transform failed",
  });

  const afterBefore = createPolicyDecisionApi({
    beforeUpdate: () => {
      throw new Error("private policy detail");
    },
    authorize: () => {
      throw new Error("must not run");
    },
  });
  const beforeFailure = await afterBefore({ update_id: 2 }, context);
  assert.equal(
    typeof beforeFailure === "object" &&
      beforeFailure !== null &&
      beforeFailure.allow,
    false,
  );
  assert.equal(
    typeof beforeFailure === "object" &&
      beforeFailure !== null &&
      beforeFailure.reason,
    "before_update failed",
  );

  const afterAuthorize = createPolicyDecisionApi({
    authorize: () => {
      throw new Error("private authorization detail");
    },
    rate: () => {
      throw new Error("must not run");
    },
    rateBuckets: { requests: { capacity: 1, refillPerSecond: 1 } },
  });
  const authFailure = await afterAuthorize({ update_id: 3 }, context);
  assert.equal(
    typeof authFailure === "object" &&
      authFailure !== null &&
      authFailure.reason,
    "authorization failed",
  );

  const invalidCost = createPolicyDecisionApi({
    rate: () => ({ bucket: "requests", cost: 0 }),
    rateBuckets: { requests: { capacity: 1, refillPerSecond: 1 } },
  });
  const rejectedCost = await invalidCost({ update_id: 4 }, context);
  assert.equal(
    typeof rejectedCost === "object" &&
      rejectedCost !== null &&
      rejectedCost.allow,
    false,
  );
  assert.equal(
    typeof rejectedCost === "object" &&
      rejectedCost !== null &&
      rejectedCost.reason,
    "invalid rate bucket or cost",
  );

  const missingBucket = createPolicyDecisionApi({
    rate: () => ({ bucket: "unconfigured" }),
    rateBuckets: { requests: { capacity: 1, refillPerSecond: 1 } },
  });
  const rejectedBucket = await missingBucket({ update_id: 5 }, context);
  assert.equal(
    typeof rejectedBucket === "object" &&
      rejectedBucket !== null &&
      rejectedBucket.reason,
    "unknown rate bucket",
  );

  const inheritedBucket = createPolicyDecisionApi({
    rate: () => ({ bucket: "toString" }),
    rateBuckets: { requests: { capacity: 1, refillPerSecond: 1 } },
  });
  const rejectedInherited = await inheritedBucket({ update_id: 6 }, context);
  assert.equal(
    typeof rejectedInherited === "object" &&
      rejectedInherited !== null &&
      rejectedInherited.reason,
    "unknown rate bucket",
  );
});

test("policy decision API is exercised by durable queue admission middleware", async () => {
  const handled: number[] = [];
  const context = {
    api: { call: async <T>() => undefined as T },
    signal: new AbortController().signal,
  };
  const middleware = createPolicyDecisionApi({
    beforeUpdate: () => ({ allow: false, reason: "maintenance" }),
    authorize: () => {
      throw new Error("authorization should not run after a denial");
    },
  });
  const queue = new DurableQueue(
    2,
    (update) => {
      handled.push(update.update_id);
    },
    context,
    { middleware },
  );
  queue.start(1);
  try {
    assert.equal(await queue.push({ update_id: 21 }), true);
    for (let tries = 0; queue.stats.processed === 0 && tries < 100; tries++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(queue.stats.processed, 1);
    assert.deepEqual(handled, []);
    assert.equal(queue.stats.failed, 0);
  } finally {
    await queue.stop();
  }
});

import {
  ClusterCoordinator,
  FileCoordinationBackend,
  FileSharedQueueBackend,
  MemoryCoordinationBackend,
  MemorySharedQueueBackend,
  SharedUpdateQueue,
} from "../src/coordination.js";
import { BotRuntime } from "../src/runtime.js";

test("leases serialize concurrent owners, renew by epoch, and recover after expiry", async () => {
  const backend = new MemoryCoordinationBackend();
  const contenders = await Promise.all([
    backend.acquireLease("poller", "a", 100, 50),
    backend.acquireLease("poller", "b", 100, 50),
  ]);
  assert.equal(contenders.filter(Boolean).length, 1);
  const owner = contenders[0] ?? contenders[1]!;
  assert.equal(
    (await backend.renewLease("poller", owner.nodeId, owner.epoch, 120, 50)) !==
      undefined,
    true,
  );
  assert.equal(
    await backend.renewLease("poller", owner.nodeId, owner.epoch + 1, 121, 50),
    undefined,
  );
  assert.equal(
    await backend.acquireLease("poller", "other", 169, 50),
    undefined,
  );
  const recovered = await backend.acquireLease("poller", "other", 170, 50);
  assert.equal(recovered?.epoch, owner.epoch + 1);
  assert.equal(
    await backend.releaseLease("poller", owner.nodeId, owner.epoch),
    false,
  );
});

test("file coordination instances provide cross-instance lease exclusion and renewal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-coordination-"));
  try {
    const left = new FileCoordinationBackend(directory);
    const right = new FileCoordinationBackend(directory);
    const results = await Promise.all([
      left.acquireLease("poller", "left", 10, 100),
      right.acquireLease("poller", "right", 10, 100),
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    const lease = results[0] ?? results[1]!;
    const backend = lease.nodeId === "left" ? left : right;
    assert.ok(
      await backend.renewLease("poller", lease.nodeId, lease.epoch, 50, 100),
    );
    assert.equal(
      await (lease.nodeId === "left" ? right : left).acquireLease(
        "poller",
        "other",
        149,
        100,
      ),
      undefined,
    );
    assert.equal(
      (
        await (lease.nodeId === "left" ? right : left).acquireLease(
          "poller",
          "other",
          150,
          100,
        )
      )?.epoch,
      lease.epoch + 1,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("shared queue claims are exclusive, expire for recovery, and follow new owner", async () => {
  const memory = new MemorySharedQueueBackend();
  await memory.enqueue({
    id: "one",
    routingKey: "chat-1",
    ownerNodeId: "old",
    payload: { value: 7 },
  });
  const concurrent = await Promise.all([
    memory.claim("old", "worker-a", 0, 10, 1),
    memory.claim("old", "worker-b", 0, 10, 1),
  ]);
  assert.equal(concurrent.flat().length, 1);
  assert.equal(await memory.ack("old", "one", "wrong-worker"), false);
  assert.equal((await memory.claim("old", "worker-b", 10, 10, 1)).length, 1);
  assert.equal(await memory.ack("old", "one", "worker-b"), true);

  const directory = await mkdtemp(join(tmpdir(), "lazygram-shared-queue-"));
  try {
    const backendA = new FileSharedQueueBackend(directory);
    const backendB = new FileSharedQueueBackend(directory);
    const coordination = new MemoryCoordinationBackend();
    const oldNode = new ClusterCoordinator("old", coordination, 10);
    await oldNode.heartbeat(0);
    const shared = new SharedUpdateQueue(oldNode, backendA);
    const key = "route-that-was-owned";
    assert.equal(
      await shared.enqueue("stable-id", key, { value: "durable" }, 0),
      true,
    );
    assert.equal(
      await backendB.enqueue({
        id: "stable-id",
        routingKey: key,
        ownerNodeId: "different-owner",
        payload: { value: "duplicate" },
      }),
      false,
      "duplicate IDs remain idempotent when ownership changes",
    );
    const owner = await oldNode.owner(key, 0);
    assert.ok(owner);
    const claims = await Promise.all([
      backendA.claim(owner.nodeId, "worker-a", 0, 10, 1),
      backendB.claim(owner.nodeId, "worker-b", 0, 10, 1),
    ]);
    assert.equal(claims.flat().length, 1);
    const expired = await backendB.claim(owner.nodeId, "worker-b", 10, 10, 1);
    assert.equal(expired.length, 1);
    assert.equal(
      await backendA.ack(owner.nodeId, "stable-id", "worker-a"),
      false,
    );
    assert.equal(
      await backendB.ack(owner.nodeId, "stable-id", "worker-b"),
      true,
    );

    // An item tied to a departed owner remains discoverable and can be reclaimed.
    await coordination.heartbeat({ nodeId: "old", lastSeenAt: 20 });
    const item = {
      id: "move",
      routingKey: key,
      payload: "recovered",
      ownerNodeId: owner.nodeId,
    };
    await backendA.enqueue(item);
    await coordination.heartbeat({ nodeId: "new", lastSeenAt: 40 });
    const newNode = new ClusterCoordinator("new", coordination, 10);
    const newRouter = new SharedUpdateQueue(newNode, backendB);
    const recovered = await newRouter.claim(40, 100, 10);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.id, "move");
    assert.equal(await newRouter.ack(recovered[0]!), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRuntime starts polling only after acquiring its configured lease", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    await new Promise((resolve) => setTimeout(resolve, 2));
    return new Response(JSON.stringify({ ok: true, result: [] }), {
      status: 200,
    });
  };
  const backend = new MemoryCoordinationBackend();
  const config = {
    token: "test-token",
    listenHost: "127.0.0.1",
    listenPort: 0,
    webhookPath: "/hook",
    queueCapacity: 10,
    workers: 1,
    healthPath: "/health",
    readyPath: "/ready",
    metricsPath: "/metrics",
    polling: { enabled: true, timeoutSeconds: 0 },
  };
  const runtime = new BotRuntime(config, async () => {}, {}, undefined, {
    backend,
    nodeId: "runtime-node",
    leaseName: "poller",
    leaseTtlMs: 100,
    heartbeatIntervalMs: 20,
    memberTtlMs: 200,
  });
  try {
    await runtime.start();
    for (let i = 0; i < 100 && requests === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(requests > 0, "lease-owned poller should issue getUpdates");
  } finally {
    await runtime.stop();
    globalThis.fetch = originalFetch;
  }
});

test("callback payload routes match callback data, not callback IDs", async () => {
  const bot = new NativeBot();
  let handled = 0;
  bot.route("callback_query:menu", () => {
    handled += 100;
  });
  bot.route("callback_query:approve", () => {
    handled += 1;
  });
  await bot.handler()(
    {
      update_id: 1,
      callback_query: {
        id: "menu",
        data: "approve",
        message: { text: "Menu" },
      },
    },
    {
      api: { call: async <T>() => undefined as T },
      signal: new AbortController().signal,
    },
  );
  assert.equal(handled, 1);
});

test("native routes reject empty patterns, empty filters, and unknown events", () => {
  const bot = new NativeBot();
  const handler = () => undefined;
  assert.throws(() => bot.route("", handler), /non-empty string/);
  assert.throws(
    () => bot.route("callback_query:", handler),
    /payload must be non-empty/,
  );
  assert.throws(
    () => bot.on("not_a_telegram_event", handler),
    /unsupported Telegram update event/,
  );
  assert.doesNotThrow(() => bot.on("callback_query", handler));
});

test("TelegramClient rejects getUpdates until an active webhook is removed", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  const api = new TelegramClient("test-token");
  try {
    await api.call("setWebhook", { url: "https://example.com/hook" });
    await assert.rejects(api.call("getUpdates"), /webhook is active/);
    assert.equal(requests, 1, "guard should prevent a conflicting API request");
    await api.call("deleteWebhook");
    await api.call("getUpdates");
    assert.equal(requests, 3);
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("TelegramClient rejects local media without a configured file root", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  const api = new TelegramClient("test-token");
  try {
    await assert.rejects(
      api.call("sendPhoto", { photo: "./assets/photo.jpg" }),
      /requires a configured LL_TS_FILE_ROOT/,
    );
    await assert.rejects(
      api.call("sendMediaGroup", {
        media: [
          { type: "photo", media: "./assets/one.jpg" },
          { type: "photo", media: "https://example.com/two.jpg" },
        ],
      }),
      /requires a configured LL_TS_FILE_ROOT/,
    );
    assert.equal(requests, 0, "unsafe local references must fail before HTTP");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("TelegramClient normalizes Telegram aliases and rejects ambiguous fields", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let body = "";
  globalThis.fetch = async (_input, init) => {
    requests++;
    body = String(init?.body);
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  const api = new TelegramClient("test-token");
  try {
    await api.call("sendMessage", {
      chat_id: 1,
      text: "Choose",
      reply_markup: {
        keyboard: [
          [
            {
              text: "Request",
              type: "KeyboardButtonRequestUser",
              request_user: { request_id: 7 },
            },
          ],
        ],
      },
    });
    const normalized = JSON.parse(body) as {
      reply_markup: { keyboard: [[Record<string, unknown>]] };
    };
    assert.equal(
      normalized.reply_markup.keyboard[0][0].type,
      "KeyboardButtonRequestUsers",
    );
    assert.deepEqual(normalized.reply_markup.keyboard[0][0].request_users, {
      request_id: 7,
    });

    await assert.rejects(
      api.call("sendMessage", {
        chat_id: 1,
        text: "Choose",
        reply_markup: {
          keyboard: [
            [
              {
                text: "Request",
                request_user: { request_id: 7 },
                request_users: { request_id: 8 },
              },
            ],
          ],
        },
      }),
      /duplicate values for aliased field request_users/,
    );
    assert.equal(requests, 1, "ambiguous aliases must fail before HTTP");
    assert.deepEqual(
      normalizeTelegramCompatibility({
        nested: [{ type: "KeyboardButtonRequestUser" }],
      }),
      { nested: [{ type: "KeyboardButtonRequestUsers" }] },
    );
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("Telegram 429 errors expose retry_after without automatic retry", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 17, migrate_to_chat_id: -1007 },
      }),
      { status: 429, statusText: "Too Many Requests" },
    );
  };
  const api = new TelegramClient("test-token");
  try {
    await assert.rejects(
      api.call("sendMessage", { chat_id: 1, text: "Hi" }),
      (error: unknown) => {
        assert.ok(error instanceof TelegramApiError);
        assert.equal(error.errorCode, 429);
        assert.equal(error.retryAfterSeconds, 17);
        assert.equal(error.migrateToChatId, -1007);
        return true;
      },
    );
    assert.equal(requests, 1, "retry policy remains under caller control");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("Telegram API helpers encode POST form and GET query requests safely", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{
    url: string;
    method: string;
    contentType: string | null;
    body: string;
  }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      method: String(init?.method),
      contentType: new Headers(init?.headers).get("content-type"),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  const api = new TelegramClient(
    "secret-token",
    30_000,
    undefined,
    undefined,
    1_000_000,
  );
  try {
    await api.callForm("sendMessage", {
      chat_id: 7,
      text: "A & B",
      entities: [{ type: "bold" }],
    });
    await api.callGet("getUpdates", {
      offset: 9,
      allowed_updates: ["message", "callback_query"],
    });
    assert.equal(requests[0]?.method, "POST");
    assert.match(
      requests[0]?.contentType ?? "",
      /application\/x-www-form-urlencoded/,
    );
    assert.equal(
      requests[0]?.body,
      "chat_id=7&text=A+%26+B&entities=%5B%7B%22type%22%3A%22bold%22%7D%5D",
    );
    assert.equal(requests[1]?.method, "GET");
    assert.equal(requests[1]?.contentType, null);
    assert.match(requests[1]?.url ?? "", /offset=9/);
    assert.match(
      requests[1]?.url ?? "",
      /allowed_updates=%5B%22message%22%2C%22callback_query%22%5D/,
    );
    assert.equal(requests[1]?.body, "");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("schema-checked calls require catalog and validate required, unknown, and basic parameter types", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  const api = new TelegramClient(
    "checked-token",
    30_000,
    undefined,
    undefined,
    1_000_000,
  );
  try {
    assert.throws(
      () => api.callChecked("sendMessage", { chat_id: 1, text: "hi" }),
      /schema is not installed/,
    );
    installApiSchema({
      version: "Bot API 9.0",
      methods: {
        sendMessage: {
          name: "sendMessage",
          fields: [
            { name: "chat_id", required: true, types: ["Integer", "String"] },
            { name: "text", required: true, types: ["String"] },
            {
              name: "disable_notification",
              required: false,
              types: ["Boolean"],
            },
          ],
        },
      },
    });
    assert.throws(
      () => api.callChecked("sendMessage", { chat_id: 1 }),
      /Missing required parameter text/,
    );
    assert.throws(
      () =>
        api.callChecked("sendMessage", { chat_id: 1, text: "hi", typo: true }),
      /Unknown parameter typo/,
    );
    assert.throws(
      () =>
        api.callChecked("sendMessage", {
          chat_id: 1,
          text: "hi",
          disable_notification: "yes",
        }),
      /Invalid type for parameter disable_notification/,
    );
    await api.callChecked("sendMessage", {
      chat_id: 1,
      text: "hi",
      disable_notification: false,
    });
    assert.equal(requests, 1, "validation failures must not dispatch");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("Telegram API error description redacts a token and retains structured metadata", async () => {
  const originalFetch = globalThis.fetch;
  const token = "987654:secret";
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: `token ${token}`,
        parameters: { retry_after: 3, migrate_to_chat_id: -55 },
      }),
      { status: 429 },
    );
  const api = new TelegramClient(
    token,
    30_000,
    undefined,
    undefined,
    1_000_000,
  );
  try {
    await assert.rejects(api.call("sendMessage", {}), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.errorCode, 429);
      assert.equal(error.retryAfterSeconds, 3);
      assert.equal(error.migrateToChatId, -55);
      assert.doesNotMatch(
        error.message,
        new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      assert.match(error.message, /\[redacted\]/);
      return true;
    });
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});
