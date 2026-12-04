import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get as httpGet } from "node:http";
import {
  createShortestBot,
  parseShortestSyntax,
  ShortestSyntaxError,
} from "../src/shortest.js";
import { fileReference, fileReferencePath } from "../src/file-reference.js";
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
import {
  configFromEnv,
  loadConfig,
  validateRuntimeConfig,
} from "../src/config.js";
import { RequestRateLimiter } from "../src/rate-limit.js";
import {
  createPolicyDecisionApi,
  createUpdatePipeline,
} from "../src/middleware.js";
import { DurableQueue } from "../src/queue.js";
import { decodeFrames, encodeFrame } from "../src/persistence.js";
import { UpdateDeduplicator } from "../src/dedup.js";
import { TlsCertificateReloader } from "../src/tls-reload.js";
import { ACL, AuditLog, createAclMiddleware } from "../src/security.js";
import { IntervalScheduler } from "../src/scheduler.js";
import { NativeBot } from "../src/dsl.js";
import {
  TelegramClient,
  TelegramApiError,
  normalizeTelegramCompatibility,
} from "../src/telegram.js";

function getHttpText(url: string): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    httpGet(url, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode, body }));
    }).on("error", reject);
  });
}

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
  assert.equal(configFromEnv({}).maxRetries, undefined);
  assert.equal(configFromEnv({}).retryBaseDelayMs, undefined);
  assert.equal(configFromEnv({}).deadLetterMaxBytes, undefined);
  assert.equal(configFromEnv({}).webhookBodyLimitBytes, 4 * 1024 * 1024);
  assert.equal(
    configFromEnv({ LL_TS_WEBHOOK_BODY_LIMIT_BYTES: "4096" })
      .webhookBodyLimitBytes,
    4096,
  );
  assert.equal(
    configFromEnv({ LL_TS_DLQ_PATH: "dead.bin", LL_TS_DLQ_MAX_BYTES: "4096" })
      .deadLetterMaxBytes,
    4096,
  );
  assert.equal(
    configFromEnv({ LL_TS_REJECT_WEBHOOK_UPDATES: "true" })
      .rejectWebhookUpdates,
    true,
  );
  assert.equal(
    configFromEnv({ LL_TS_TELEGRAM_REQUESTS_PER_SECOND: "12.5" })
      .telegramRequestsPerSecond,
    12.5,
  );
  assert.equal(
    configFromEnv({ LL_TS_MAX_RETRIES: "4", LL_TS_RETRY_BASE_DELAY_MS: "800" })
      .maxRetries,
    4,
  );
  assert.equal(
    configFromEnv({ LL_TS_RETRY_BASE_DELAY_MS: "800" }).retryBaseDelayMs,
    800,
  );
  for (const env of [
    { LL_TS_MAX_RETRIES: "-1" },
    { LL_TS_MAX_RETRIES: "1001" },
    { LL_TS_RETRY_BASE_DELAY_MS: "0" },
    { LL_TS_RETRY_BASE_DELAY_MS: "60001" },
  ])
    assert.throws(
      () => validateRuntimeConfig(configFromEnv(env)),
      /maxRetries|retryBaseDelayMs/,
    );
  for (const value of ["-1", "1.5", "2147483648"])
    assert.throws(
      () =>
        validateRuntimeConfig(
          configFromEnv({
            LL_TS_DLQ_PATH: "dead.bin",
            LL_TS_DLQ_MAX_BYTES: value,
          }),
        ),
      /deadLetterMaxBytes/,
    );
  assert.throws(
    () => validateRuntimeConfig(configFromEnv({ LL_TS_DLQ_MAX_BYTES: "4096" })),
    /deadLetterPath/,
  );
  assert.throws(
    () =>
      validateRuntimeConfig(
        configFromEnv({ LL_TS_TELEGRAM_REQUESTS_PER_SECOND: "0" }),
      ),
    /telegramRequestsPerSecond/,
  );
  assert.throws(
    () =>
      validateRuntimeConfig(
        configFromEnv({ LL_TS_WEBHOOK_BODY_LIMIT_BYTES: "0" }),
      ),
    /webhookBodyLimitBytes/,
  );
});

test("TLS reload interval is opt-in and bounded", () => {
  const config = configFromEnv({});
  assert.equal(config.tls, undefined);
  const valid = {
    ...config,
    tls: { cert: "/cert.pem", key: "/key.pem", reloadIntervalMs: 100 },
  };
  assert.doesNotThrow(() => validateRuntimeConfig(valid));
  for (const reloadIntervalMs of [1, 99, 3_600_001, Number.NaN])
    assert.throws(
      () =>
        validateRuntimeConfig({
          ...valid,
          tls: { ...valid.tls, reloadIntervalMs },
        }),
      /tls.reloadIntervalMs/,
    );
});

test("TLS reload polls both files, preserves active context on failure, then retries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-tls-reload-"));
  const cert = join(directory, "server-cert.pem");
  const key = join(directory, "server-key.pem");
  await writeFile(cert, "initial certificate fixture");
  await writeFile(key, "initial key fixture");
  const applied: string[] = [];
  const reloader = await TlsCertificateReloader.start(
    {
      setSecureContext: (options) => {
        if (String(options.key).includes("invalid"))
          throw new Error("invalid test key");
        applied.push(String(options.cert));
      },
    },
    { cert, key },
    100,
  );
  const pause = () => new Promise((resolve) => setTimeout(resolve, 150));
  try {
    await writeFile(cert, "replacement certificate fixture");
    await writeFile(key, "invalid replacement key fixture");
    await pause();
    assert.deepEqual(
      applied,
      [],
      "failed update must not replace active context",
    );

    await writeFile(key, "repaired replacement key fixture");
    await pause();
    assert.equal(applied.length, 1);
    assert.equal(applied[0], "replacement certificate fixture");
  } finally {
    reloader.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("runtime configuration validates optional webhook deduplication limits", () => {
  assert.equal(
    configFromEnv({ LL_TS_WEBHOOK_DEDUP_DISABLE: "true" }).webhookDedup,
    false,
  );
  assert.deepEqual(
    configFromEnv({ LL_TS_WEBHOOK_DEDUP_WINDOW_MS: "5000" }).webhookDedup,
    { windowMs: 5000, maxEntries: 100_000 },
  );
  assert.throws(
    () =>
      validateRuntimeConfig({
        token: "test",
        listenHost: "127.0.0.1",
        listenPort: 0,
        webhookPath: "/hook",
        queueCapacity: 1,
        workers: 1,
        healthPath: "/health",
        readyPath: "/ready",
        metricsPath: "/metrics",
        webhookDedup: { maxEntries: 0 },
      }),
    /webhookDedup.maxEntries/,
  );
});

test("runtime configuration loads TOML values and retains environment defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-config-"));
  const path = join(directory, "runtime.toml");
  await writeFile(
    path,
    [
      'token = "toml-token"',
      'listenHost = "127.0.0.1"',
      "listenPort = 9123",
      'webhookPath = "/hook"',
      "queueCapacity = 32",
      "workers = 3",
      'healthPath = "/health"',
      'readyPath = "/ready"',
      'metricsPath = "/metrics"',
      "[polling]",
      "enabled = true",
      "timeoutSeconds = 20",
    ].join("\n"),
  );
  try {
    const config = await loadConfig(path);
    assert.equal(config.token, "toml-token");
    assert.equal(config.listenPort, 9123);
    assert.equal(config.workers, 3);
    assert.equal(config.webhookBodyLimitBytes, 4 * 1024 * 1024);
    assert.equal(config.polling?.enabled, true);
    assert.equal(config.polling?.timeoutSeconds, 20);
    validateRuntimeConfig(config);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("runtime configuration maps supported canonical Go TOML sections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-go-config-"));
  const path = join(directory, "lazygram.toml");
  await writeFile(
    path,
    [
      'listen = "127.0.0.1:9124"',
      "workers = 4",
      "queue_capacity = 200",
      'queue_spool_path = "spool.bin"',
      "[telegram]",
      'token = "toml-token"',
      'webhook_path = "/hook"',
      'mode = "polling"',
      "polling_limit = 50",
      "polling_timeout_seconds = 25",
      'polling_offset_path = "offset.bin"',
      "[security]",
      "mtls = true",
      'cert = "server.pem"',
      'key = "server.key"',
      'ca = "root.pem"',
      'webhook_secret = "test-secret"',
      "tls_auto_reload = true",
      "tls_reload_seconds = 45",
      "[runtime]",
      "max_retries = 4",
      "retry_base_seconds = 2",
      'dead_letter_path = "dead.bin"',
      "dead_letter_max_bytes = 8192",
      'metrics_path = "/metrics"',
    ].join("\n"),
  );
  try {
    const config = await loadConfig(path);
    assert.equal(config.listenHost, "127.0.0.1");
    assert.equal(config.listenPort, 9124);
    assert.equal(config.queueCapacity, 200);
    assert.equal(config.spoolPath, "spool.bin");
    assert.equal(config.deadLetterPath, "dead.bin");
    assert.equal(config.deadLetterMaxBytes, 8192);
    assert.equal(config.maxRetries, 4);
    assert.equal(config.retryBaseDelayMs, 2000);
    assert.equal(config.webhookSecret, "test-secret");
    assert.deepEqual(config.polling, {
      enabled: true,
      timeoutSeconds: 25,
      offsetPath: "offset.bin",
      limit: 50,
    });
    assert.deepEqual(config.tls, {
      cert: "server.pem",
      key: "server.key",
      ca: "root.pem",
      requestCert: true,
      reloadIntervalMs: 45_000,
    });
    validateRuntimeConfig(config);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("DurableQueue applies configured retry count before durable dead-lettering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-retry-config-"));
  const deadLetterPath = join(directory, "deadletters.bin");
  let attempts = 0;
  const queue = new DurableQueue(
    2,
    async () => {
      attempts++;
      throw new Error("permanent test failure");
    },
    {
      api: { call: async <T>() => undefined as T },
      signal: new AbortController().signal,
    },
    { maxRetries: 0, baseDelayMs: 10, deadLetterPath },
  );
  try {
    assert.equal(
      await queue.push({ update_id: 9101, message: { text: "x" } }),
      true,
    );
    queue.start(1);
    const deadline = Date.now() + 2_000;
    while (queue.stats.deadLettered === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(attempts, 1);
    assert.equal(queue.stats.deadLettered, 1);
    assert.ok((await readFile(deadLetterPath)).length > 0);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("DurableQueue preserves pending DLQ writes and does not rerun failed handlers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-dlq-limit-"));
  const deadLetterPath = join(directory, "deadletters.bin");
  const spoolPath = join(directory, "queue.bin");
  await writeFile(deadLetterPath, Buffer.alloc(4096));
  let attempts = 0;
  const queue = new DurableQueue(
    2,
    async () => {
      attempts++;
      throw new Error("permanent test failure");
    },
    {
      api: { call: async <T>() => undefined as T },
      signal: new AbortController().signal,
    },
    {
      maxRetries: 0,
      baseDelayMs: 10,
      spoolPath,
      deadLetterPath,
      maxDeadLetterBytes: 4096,
    },
  );
  try {
    assert.equal(
      await queue.push({ update_id: 9102, message: { text: "x" } }),
      true,
    );
    queue.start(1);
    const deadline = Date.now() + 2_000;
    while (
      (queue.stats.failed === 0 ||
        queue.stats.queueDepth + queue.stats.queueInflight !== 1) &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(attempts, 1);
    assert.equal(queue.stats.deadLettered, 0);
    assert.equal(queue.stats.queueDepth + queue.stats.queueInflight, 1);
    const pendingEntries = decodeFrames<{ deadLetterError?: string }>(
      await readFile(spoolPath),
    );
    assert.ok(
      pendingEntries.some((entry) => typeof entry.deadLetterError === "string"),
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      attempts,
      1,
      "pending DLQ retries must not invoke the handler",
    );
    await writeFile(deadLetterPath, Buffer.alloc(0));
    const appendDeadline = Date.now() + 2_000;
    while (
      (queue.stats.deadLettered === 0 ||
        queue.stats.queueDepth + queue.stats.queueInflight !== 0) &&
      Date.now() < appendDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(queue.stats.deadLettered, 1);
    assert.equal(queue.stats.queueDepth, 0);
    assert.equal(attempts, 1);
    assert.ok((await readFile(deadLetterPath)).length > 0);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("webhook update deduplication reserves, commits, expires, and evicts oldest entries", () => {
  let now = 0;
  let evictions = 0;
  const dedup = new UpdateDeduplicator({
    now: () => now,
    windowMs: 10,
    maxEntries: 2,
    onEviction: () => evictions++,
  });
  assert.deepEqual(dedup.reserve(1), { accepted: true, committed: false });
  assert.deepEqual(dedup.reserve(1), { accepted: false, committed: false });
  dedup.commit(1);
  assert.deepEqual(dedup.reserve(1), { accepted: true, committed: true });
  assert.deepEqual(dedup.reserve(2), { accepted: true, committed: false });
  dedup.commit(2);
  assert.deepEqual(dedup.reserve(3), { accepted: true, committed: false });
  dedup.commit(3);
  assert.equal(evictions, 1);
  assert.deepEqual(dedup.reserve(1), { accepted: true, committed: false });
  now = 11;
  assert.deepEqual(dedup.reserve(2), { accepted: true, committed: false });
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

test("shortest file() references retain upload semantics through API dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-shortest-file-"));
  await writeFile(join(directory, "manual.pdf"), "local-test-file");
  const documentMethod: ApiMethod = {
    name: "sendDocument",
    parameters: [
      { name: "document", required: true, types: ["InputFile", "String"] },
    ],
  };
  const source = '/document file("manual.pdf")';
  const catalog = [...methods, documentMethod];
  const program = parseShortestSyntax(source, catalog);
  const action = program.routes[0]?.action;
  assert.ok(action?.kind === "api");
  assert.equal(fileReferencePath(action.call.params.document), "manual.pdf");
  const dispatched: string[] = [];
  const bot = createShortestBot(source, {
    methods: catalog,
    config: { ...configFromEnv({}), fileRoot: directory },
  });
  try {
    await bot.handler()(
      {
        update_id: 77,
        message: { text: "/document", chat: { id: 123 } },
      },
      {
        api: {
          call: async () => {
            throw new Error("explicit local files must use multipart callForm");
          },
          callForm: async <T>(
            method: string,
            params: Record<string, unknown> = {},
          ) => {
            assert.equal(fileReferencePath(params.document), "manual.pdf");
            dispatched.push(method);
            return undefined as T;
          },
        },
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(dispatched, ["sendDocument"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

test("ACL grants are authoritative and an optional policy may only narrow them", async () => {
  const acl = new ACL();
  acl.grant("alice", "message.send");
  let policyCalls = 0;
  acl.policy = async (_principal, _action, payload) => {
    policyCalls++;
    assert.equal(new TextDecoder().decode(payload), '{"update_id":7}');
    return false;
  };
  assert.deepEqual(
    await acl.checkWithPayloadError(
      "alice",
      "message.send",
      new TextEncoder().encode('{"update_id":7}'),
    ),
    [false],
  );
  assert.deepEqual(await acl.checkWithError("alice", "message.send"), [true]);
  assert.equal(
    policyCalls,
    1,
    "simple ACL checks do not invoke payload policy",
  );
  assert.deepEqual(await acl.checkWithError("bob", "message.send"), [false]);
  assert.equal(
    policyCalls,
    1,
    "policy must not grant an absent ACL capability",
  );
  assert.deepEqual(
    acl.audit?.snapshot().map(({ principal, action, decision }) => ({
      principal,
      action,
      decision,
    })),
    [
      { principal: "alice", action: "message.send", decision: "blocked" },
      { principal: "alice", action: "message.send", decision: "allowed" },
      { principal: "bob", action: "message.send", decision: "blocked" },
    ],
  );
  assert.equal(acl.revoke("alice", "message.send"), true);
  assert.equal(acl.revoke("alice", "message.send"), false);
});

test("AuditLog bounds snapshots, sanitizes TSV fields, and appends records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-audit-"));
  const path = join(directory, "audit.tsv");
  const audit = new AuditLog({
    path,
    maxEntries: 2,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  });
  try {
    await audit.record("first", "read", "allowed");
    await audit.record("sec\t ond", "send\nmessage", "blocked");
    await audit.record("third", "delete", "allowed");
    assert.deepEqual(
      audit.snapshot().map((entry) => entry.principal),
      ["sec  ond", "third"],
    );
    const persisted = await readFile(path, "utf8");
    assert.equal(persisted.split("\n").length, 4);
    assert.match(
      persisted,
      /sec  ond\tsend message\tblocked\t2026-01-02T03:04:05.000Z/,
    );
    assert.equal(persisted.includes("send\nmessage"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ACL audit persistence failures deny access and the middleware adapter fails closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-acl-fail-"));
  const acl = new ACL();
  acl.grant("alice", "telegram.update");
  acl.audit = new AuditLog({ path: directory });
  try {
    const [allowed, error] = await acl.checkWithError(
      "alice",
      "telegram.update",
    );
    assert.equal(allowed, false);
    assert.ok(error);
    assert.equal(await acl.check("alice", "telegram.update"), false);
    const middleware = createAclMiddleware(acl, {
      principal: (update) =>
        (update.message as { from?: { id?: number } })?.from?.id?.toString(),
      action: () => "telegram.update",
    });
    const result = await middleware(
      { update_id: 9, message: { from: { id: 1 } } },
      {
        api: { call: async <T>() => undefined as T },
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(result, {
      allow: false,
      reason: "ACL denied or audit failed",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
    assert.equal(
      first.stats.queueSpoolBytes,
      (await readFile(spoolPath)).length,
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
      recovered.stats.queueSpoolBytes,
      (await readFile(spoolPath)).length,
    );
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

test("BotRuntime drops policy-denied poll updates before queue admission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-poll-policy-"));
  const originalFetch = globalThis.fetch;
  let firstPoll = true;
  globalThis.fetch = async (input) => {
    assert.ok(String(input).includes("/getUpdates"));
    if (firstPoll) {
      firstPoll = false;
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 101,
              message: { message_id: 1, text: "denied" },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: [] }), {
      status: 200,
    });
  };
  const handled: number[] = [];
  const offsetPath = join(directory, "offset.txt");
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      queueCapacity: 10,
      spoolPath: join(directory, "queue.bin"),
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
      polling: { enabled: true, timeoutSeconds: 0, offsetPath },
    },
    (update) => {
      handled.push(update.update_id);
    },
    {},
    () => ({ allow: false, reason: "unauthorized" }),
  );
  try {
    await runtime.start();
    let savedOffset = Buffer.alloc(0);
    for (
      let tries = 0;
      tries < 100 &&
      (savedOffset.length !== 20 || savedOffset.readBigUInt64BE(4) !== 102n);
      tries++
    ) {
      try {
        savedOffset = await readFile(offsetPath);
      } catch {
        // The first offset commit has not been written yet.
      }
      if (savedOffset.length !== 20 || savedOffset.readBigUInt64BE(4) !== 102n)
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(savedOffset.length, 20);
    assert.equal(savedOffset.toString("ascii", 0, 4), "LGO1");
    assert.equal(savedOffset.readBigUInt64BE(4), 102n);
    assert.equal(savedOffset.readUInt32BE(12), 0x43e57ca3);
    assert.deepEqual(handled, []);
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const ready = await getHttpText(`http://127.0.0.1:${address.port}/ready`);
    assert.equal(ready.status, 200);
    const metrics = await getHttpText(
      `http://127.0.0.1:${address.port}/metrics`,
    );
    assert.match(metrics.body, /ll_ts_polling_requests_total [1-9]\d*\n/);
    assert.match(metrics.body, /ll_ts_policy_rejected_total 1\n/);
    assert.match(metrics.body, /ll_ts_queue_enqueued_total 0\n/);
  } finally {
    await runtime.stop();
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRuntime refuses corrupted polling offsets and reports not ready", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-offset-corrupt-"));
  const originalFetch = globalThis.fetch;
  let telegramRequests = 0;
  globalThis.fetch = async () => {
    telegramRequests++;
    return new Response(JSON.stringify({ ok: true, result: [] }), {
      status: 200,
    });
  };
  const offsetPath = join(directory, "offset.txt");
  const corrupt = Buffer.alloc(20);
  corrupt.write("LGO1", 0, "ascii");
  corrupt.writeBigUInt64BE(12n, 4);
  corrupt.writeUInt32BE(0xee82f4e5, 12);
  corrupt[11] ^= 1;
  await writeFile(offsetPath, corrupt);
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      queueCapacity: 10,
      spoolPath: join(directory, "queue.bin"),
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
      polling: { enabled: true, timeoutSeconds: 0, offsetPath },
    },
    async () => {},
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    let ready: { status?: number; body: string } = { body: "" };
    for (let tries = 0; tries < 100; tries++) {
      ready = await getHttpText(`http://127.0.0.1:${address.port}/ready`);
      if (ready.body.includes("polling offset checksum mismatch")) break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(ready.status, 503);
    assert.match(ready.body, /polling offset checksum mismatch/);
    assert.equal(telegramRequests, 0);
    assert.deepEqual(await readFile(offsetPath), corrupt);
    const metrics = await getHttpText(
      `http://127.0.0.1:${address.port}/metrics`,
    );
    assert.match(metrics.body, /ll_ts_polling_errors_total 1\n/);
  } finally {
    await runtime.stop();
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("BotRuntime acknowledges duplicate webhook updates without enqueuing twice", async () => {
  const handled: number[] = [];
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "test-secret",
      webhookDedup: { windowMs: 60_000, maxEntries: 1 },
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async (update) => {
      handled.push(update.update_id);
    },
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const endpoint = `http://127.0.0.1:${address.port}/hook`;
    const send = (updateId: number) =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "test-secret",
        },
        body: JSON.stringify({
          update_id: updateId,
          message: { message_id: 1, text: "hello" },
        }),
      });
    assert.equal((await send(123)).status, 202);
    const duplicate = await send(123);
    assert.equal(duplicate.status, 202);
    assert.deepEqual(await duplicate.json(), {
      accepted: true,
      duplicate: true,
    });
    assert.equal((await send(124)).status, 202);
    const metrics = await fetch(`http://127.0.0.1:${address.port}/metrics`);
    assert.match(
      await metrics.text(),
      /ll_ts_webhook_dedup_evictions_total 1\n/,
    );
    assert.equal((await send(0)).status, 400);
    const counterResponse = await fetch(
      `http://127.0.0.1:${address.port}/metrics`,
    );
    const counters = await counterResponse.text();
    assert.match(counters, /ll_ts_webhook_accepted_total 2\n/);
    assert.match(counters, /ll_ts_webhook_rejected_total 2\n/);
    assert.match(counters, /ll_ts_queue_enqueued_total 2\n/);
    for (let tries = 0; handled.length === 0 && tries < 100; tries++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.deepEqual(handled, [123, 124]);
  } finally {
    await runtime.stop();
  }
});

test("BotRuntime applies webhook middleware before queue admission", async () => {
  const handled: Array<{ transformed: unknown; tags: readonly string[] }> = [];
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "test-secret",
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    (update, context) => {
      handled.push({
        transformed: update.transformed,
        tags: context.middlewareTags ?? [],
      });
    },
    {},
    (update) => {
      const message = update.message as { text?: string };
      if (message.text === "deny")
        return { allow: false, reason: "unauthorized" };
      return {
        allow: true,
        update: { ...update, transformed: true },
        tags: ["webhook-admitted"],
      };
    },
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const endpoint = `http://127.0.0.1:${address.port}/hook`;
    const send = (updateId: number, text: string) =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "test-secret",
        },
        body: JSON.stringify({
          update_id: updateId,
          message: { message_id: updateId, text },
        }),
      });
    assert.equal((await send(201, "deny")).status, 403);
    assert.equal((await send(202, "allow")).status, 202);
    const duplicate = await send(202, "allow");
    assert.equal(duplicate.status, 202);
    assert.deepEqual(await duplicate.json(), {
      accepted: true,
      duplicate: true,
    });
    for (let tries = 0; handled.length === 0 && tries < 100; tries++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.deepEqual(handled, [
      { transformed: true, tags: ["webhook-admitted"] },
    ]);
  } finally {
    await runtime.stop();
  }
});

test("BotRuntime rejects webhook updates when configured", async () => {
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      rejectWebhookUpdates: true,
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async () => {},
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/hook`, {
      method: "POST",
      body: JSON.stringify({
        update_id: 123,
        message: { message_id: 1, text: "ignored" },
      }),
    });
    assert.equal(response.status, 404);
  } finally {
    await runtime.stop();
  }
});

test("BotRuntime enforces the configured webhook body limit", async () => {
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "test-secret",
      webhookBodyLimitBytes: 32,
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async () => {},
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/hook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "test-secret",
      },
      body: JSON.stringify({
        update_id: 123,
        message: { message_id: 1, text: "payload beyond cap" },
      }),
    });
    assert.equal(response.status, 413);
    const metrics = await fetch(`http://127.0.0.1:${address.port}/metrics`);
    assert.match(await metrics.text(), /ll_ts_webhook_rejected_total 1\n/);
  } finally {
    await runtime.stop();
  }
});

test("BotRuntime returns 503 when webhook queue admission is full", async () => {
  let enteredHandler!: () => void;
  let releaseHandler!: () => void;
  const handlerEntered = new Promise<void>((resolve) => {
    enteredHandler = resolve;
  });
  const handlerGate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "test-secret",
      queueCapacity: 1,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async () => {
      enteredHandler();
      await handlerGate;
    },
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const endpoint = `http://127.0.0.1:${address.port}/hook`;
    const send = (updateId: number) =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "test-secret",
        },
        body: JSON.stringify({
          update_id: updateId,
          message: { message_id: updateId, text: "hello" },
        }),
      });
    assert.equal((await send(301)).status, 202);
    await handlerEntered;
    assert.equal((await send(302)).status, 503);
    const metrics = await fetch(`http://127.0.0.1:${address.port}/metrics`);
    const body = await metrics.text();
    assert.match(body, /ll_ts_queue_rejected_total 1\n/);
    assert.match(body, /ll_ts_webhook_rejected_total 1\n/);
    assert.match(body, /ll_ts_queue_enqueued_total 1\n/);
    assert.match(body, /# TYPE ll_ts_queue_depth gauge\nll_ts_queue_depth 0\n/);
    assert.match(
      body,
      /# TYPE ll_ts_queue_inflight gauge\nll_ts_queue_inflight 1\n/,
    );
    assert.match(
      body,
      /# TYPE ll_ts_queue_durable gauge\nll_ts_queue_durable 0\n/,
    );
    assert.match(
      body,
      /# TYPE ll_ts_uptime_seconds gauge\nll_ts_uptime_seconds [0-9.]+\n/,
    );
  } finally {
    releaseHandler();
    await runtime.stop();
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

test("event payload filters follow reference extraction order and message text", async () => {
  const bot = new NativeBot();
  const handled: string[] = [];
  bot.route("shipping_query:user-7", () => handled.push("user"));
  bot.route("shipping_query:query-3", () => handled.push("id"));
  bot.route("inline_query:inline-9", () => handled.push("inline-id"));
  bot.route("message:caption-only", () => handled.push("caption"));

  const handler = bot.handler();
  const context = {
    api: { call: async <T>() => undefined as T },
    signal: new AbortController().signal,
  };
  await handler(
    {
      update_id: 1,
      shipping_query: { id: "query-3", user_id: "user-7" },
    },
    context,
  );
  await handler({ update_id: 2, inline_query: { id: "inline-9" } }, context);
  await handler(
    { update_id: 3, message: { caption: "caption-only" } },
    context,
  );

  assert.deepEqual(handled, ["id", "inline-id"]);
});

test("shortest runtime acknowledges callback queries without a matching route", async () => {
  const bot = createShortestBot('callback_query:approve "Approved"', {
    methods,
  });
  const calls: Array<[string, Record<string, unknown>]> = [];
  const handler = bot.handler();
  const context = {
    api: {
      call: async <T>(method: string, params: Record<string, unknown> = {}) => {
        calls.push([method, params]);
        return undefined as T;
      },
    },
    signal: new AbortController().signal,
  };
  await handler(
    {
      update_id: 42,
      callback_query: { id: "callback-42", data: "reject" },
    },
    context,
  );
  await handler(
    {
      update_id: 43,
      callback_query: { id: "callback-43", data: "approve" },
    },
    context,
  );
  assert.deepEqual(calls, [
    ["answerCallbackQuery", { callback_query_id: "callback-42" }],
    [
      "answerCallbackQuery",
      { callback_query_id: "callback-43", text: "Approved" },
    ],
  ]);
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
    await assert.rejects(
      api.call("setWebhook", { url: "https://example.com/next" }),
      /after polling/,
    );
    assert.equal(requests, 3, "polling mode should block webhook registration");
    await api.call("deleteWebhook");
    await api.call("setWebhook", { url: "https://example.com/next" });
    assert.equal(requests, 5);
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

test("TelegramClient enforces canonical multipart upload limits before dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lazygram-upload-limits-"));
  const photo = join(directory, "photo.bin");
  const tooLarge = join(directory, "oversized.bin");
  await writeFile(photo, new Uint8Array());
  await truncate(photo, 10 * 1024 * 1024 + 1);
  await writeFile(tooLarge, new Uint8Array());
  await truncate(tooLarge, 50 * 1024 * 1024 + 1);
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let multipartBody: FormData | undefined;
  let serializedBody = "";
  globalThis.fetch = async (_input, init) => {
    requests++;
    if (init?.body instanceof FormData) multipartBody = init.body;
    else serializedBody = String(init?.body);
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  const api = new TelegramClient(
    "upload-limit-token",
    30_000,
    directory,
    undefined,
    1_000_000,
  );
  try {
    await assert.rejects(
      api.call("sendPhoto", { photo: "./photo.bin" }),
      /Telegram request was not sent/,
    );
    assert.equal(requests, 0);
    await api.call("sendDocument", { document: "./photo.bin" });
    assert.equal(requests, 1, "files up to the general 50 MiB limit are sent");
    await api.call("sendDocument", { document: fileReference("./photo.bin") });
    assert.equal(requests, 2, "explicit file references use multipart upload");
    assert.ok(multipartBody?.get("document") instanceof Blob);
    await api.call("sendDocument", {
      document: fileReference("file_id:remote-document"),
    });
    assert.equal(
      JSON.parse(serializedBody).document,
      "file_id:remote-document",
      "remote file references are unwrapped before JSON serialization",
    );
    assert.equal(requests, 3);
    await assert.rejects(
      api.call("sendDocument", { document: "./oversized.bin" }),
      /Telegram request was not sent/,
    );
    assert.equal(requests, 3, "oversized files must fail before HTTP dispatch");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("TelegramClient normalizes Telegram aliases and rejects ambiguous fields", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let body = "";
  let endpoint = "";
  globalThis.fetch = async (input, init) => {
    requests++;
    endpoint = String(input);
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

    await api.call("kickChatMember", { chat_id: 1, user_id: 2 });
    assert.ok(endpoint.endsWith("/banChatMember"));
    await api.call("getChatMembersCount", { chat_id: 1 });
    assert.ok(endpoint.endsWith("/getChatMemberCount"));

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
    assert.equal(requests, 3, "ambiguous aliases must fail before HTTP");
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
    installApiSchema({
      version: "Bot API 9.0",
      methods: {
        sendMessage: {
          name: "sendMessage",
          fields: [
            { name: "chat_id", required: true, types: ["Integer", "String"] },
            { name: "text", required: true, types: ["UnrecognizedType"] },
          ],
        },
      },
    });
    assert.throws(
      () => api.callChecked("sendMessage", { chat_id: 1, text: "hi" }),
      /Invalid type for parameter text/,
    );
    assert.equal(requests, 1, "validation failures must not dispatch");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("schema-checked calls recursively validate nested Telegram objects and arrays", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
    });
  };
  installApiSchema({
    version: "Bot API 10.5",
    methods: {
      sendMessage: {
        name: "sendMessage",
        fields: [
          { name: "chat_id", required: true, types: ["Integer", "String"] },
          { name: "text", required: true, types: ["String"] },
          {
            name: "reply_markup",
            required: false,
            types: ["InlineKeyboardMarkup"],
          },
        ],
      },
    },
    types: {
      InlineKeyboardMarkup: {
        name: "InlineKeyboardMarkup",
        fields: [
          {
            name: "inline_keyboard",
            required: true,
            types: ["Array of Array of InlineKeyboardButton"],
          },
        ],
      },
      InlineKeyboardButton: {
        name: "InlineKeyboardButton",
        fields: [
          { name: "text", required: true, types: ["String"] },
          { name: "callback_data", required: false, types: ["String"] },
          { name: "web_app", required: false, types: ["WebAppInfo"] },
        ],
      },
      WebAppInfo: {
        name: "WebAppInfo",
        fields: [{ name: "url", required: true, types: ["String"] }],
      },
    },
  });
  const api = new TelegramClient(
    "nested-test-token",
    30_000,
    undefined,
    undefined,
    1_000_000,
  );
  try {
    await api.callChecked("sendMessage", {
      chat_id: "@example",
      text: "Open app",
      reply_markup: {
        inline_keyboard: [
          [{ text: "Launch", web_app: { url: "https://example.test/app" } }],
        ],
      },
    });
    assert.throws(
      () =>
        api.callChecked("sendMessage", {
          chat_id: 1,
          text: "Invalid button",
          reply_markup: {
            inline_keyboard: [[{ callback_data: "missing text" }]],
          },
        }),
      /Invalid type for parameter reply_markup/,
    );
    assert.throws(
      () =>
        api.callChecked("sendMessage", {
          chat_id: 1,
          text: "Unknown field",
          reply_markup: {
            inline_keyboard: [[{ text: "Open", undocumented_field: true }]],
          },
        }),
      /Invalid type for parameter reply_markup/,
    );
    assert.throws(
      () =>
        api.callChecked("sendMessage", {
          chat_id: 1,
          text: "Invalid nested value",
          reply_markup: {
            inline_keyboard: [[{ text: "Launch", web_app: { url: 42 } }]],
          },
        }),
      /Invalid type for parameter reply_markup/,
    );
    assert.equal(requests, 1, "nested validation failures must not dispatch");
  } finally {
    api.close();
    globalThis.fetch = originalFetch;
  }
});

test("schema-checked calls validate declared Telegram response types", async () => {
  const originalFetch = globalThis.fetch;
  let result: unknown = {
    id: 7,
    is_bot: true,
    first_name: "Parity",
    is_premium: true,
  };
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  installApiSchema({
    version: "Bot API 10.5",
    methods: {
      getMe: {
        name: "getMe",
        fields: [],
        returns: ["User"],
      },
    },
    types: {
      User: {
        name: "User",
        fields: [
          { name: "id", required: true, types: ["Integer"] },
          { name: "is_bot", required: true, types: ["Boolean"] },
          { name: "first_name", required: true, types: ["String"] },
        ],
      },
    },
  });
  const api = new TelegramClient(
    "response-test-token",
    30_000,
    undefined,
    undefined,
    1_000_000,
  );
  try {
    assert.deepEqual(await api.callChecked("getMe"), {
      id: 7,
      is_bot: true,
      first_name: "Parity",
      is_premium: true,
    });
    result = { id: "7", is_bot: true, first_name: "Parity" };
    await assert.rejects(
      api.callChecked("getMe"),
      /Invalid response type for Telegram method getMe/,
    );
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

test("BotRuntime transfers shared inbox items into the bounded local queue with tags and nack recovery", async () => {
  const shared = new MemorySharedQueueBackend();
  const coordination = new MemoryCoordinationBackend();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const handled: Array<{ id: number; tags?: readonly string[] }> = [];
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "secret",
      queueCapacity: 1,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async (update, context) => {
      handled.push({ id: update.update_id, tags: context.middlewareTags });
      if (update.update_id === 301) await firstGate;
    },
    {},
    () => ({ allow: true, tags: ["admitted"] }),
    {
      backend: coordination,
      nodeId: "runtime-shared",
      sharedQueue: shared,
      heartbeatIntervalMs: 1_000,
      sharedQueueDrainIntervalMs: 5,
    },
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const send = (id: number) =>
      fetch(`http://127.0.0.1:${address.port}/hook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({
          update_id: id,
          message: { message_id: id, text: "hello" },
        }),
      });
    assert.equal((await send(301)).status, 202);
    for (let i = 0; i < 100 && !handled.some((item) => item.id === 301); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(handled[0], { id: 301, tags: ["admitted"] });
    assert.equal((await send(302)).status, 202);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(
      handled.map((item) => item.id),
      [301],
    );
    releaseFirst();
    for (let i = 0; i < 200 && handled.length < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(handled, [
      { id: 301, tags: ["admitted"] },
      { id: 302, tags: ["admitted"] },
    ]);
  } finally {
    releaseFirst();
    await runtime.stop();
  }
});

test("BotRuntime reports and recovers from shared coordination outages independently of polling", async () => {
  const coordination = new MemoryCoordinationBackend();
  const heartbeat = coordination.heartbeat.bind(coordination);
  let available = true;
  coordination.heartbeat = async (member) => {
    if (!available) throw new Error("simulated heartbeat outage");
    await heartbeat(member);
  };
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async () => {},
    {},
    undefined,
    {
      backend: coordination,
      nodeId: "runtime-health",
      sharedQueue: new MemorySharedQueueBackend(),
      heartbeatIntervalMs: 10,
      memberTtlMs: 1_000,
      sharedQueueDrainIntervalMs: 5,
    },
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    available = false;
    let ready: { status?: number; body: string } = { body: "" };
    for (let tries = 0; tries < 100; tries++) {
      ready = await getHttpText(`http://127.0.0.1:${address.port}/ready`);
      if (ready.status === 503) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(ready.status, 503);
    assert.match(ready.body, /simulated heartbeat outage/);
    available = true;
    for (let tries = 0; tries < 100; tries++) {
      ready = await getHttpText(`http://127.0.0.1:${address.port}/ready`);
      if (ready.status === 200) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(ready.status, 200);
    const metrics = await getHttpText(
      `http://127.0.0.1:${address.port}/metrics`,
    );
    assert.match(metrics.body, /ll_ts_shared_queue_errors_total [1-9]\d*\n/);
    assert.match(metrics.body, /ll_ts_polling_errors_total 0\n/);
  } finally {
    await runtime.stop();
  }
});

test("BotRuntime injects an application store and closes it only when opted in", async () => {
  let handled!: () => void;
  const handledOnce = new Promise<void>((resolve) => (handled = resolve));
  let closed = 0;
  let storeSignal: AbortSignal | undefined;
  const store = {
    get: async <T>(_key: string, signal?: AbortSignal) => {
      storeSignal = signal;
      return "stored" as T;
    },
    set: async () => {},
    delete: async () => {},
    close: async () => {
      closed++;
    },
  };
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "secret",
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async (_update, context) => {
      assert.equal(context.store, store);
      assert.equal(
        await context.store!.get("profile", context.signal),
        "stored",
      );
      handled();
    },
    {},
    undefined,
    undefined,
    store,
    true,
  );
  try {
    await runtime.start();
    const address = runtime.address;
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/hook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "secret",
      },
      body: JSON.stringify({
        update_id: 410,
        message: { message_id: 410, text: "hello" },
      }),
    });
    assert.equal(response.status, 202);
    await handledOnce;
    assert.ok(storeSignal);
    assert.equal(storeSignal.aborted, false);
  } finally {
    await runtime.stop();
  }
  assert.equal(closed, 1);
});

test("NativeBot forwards optional coordination into the shared runtime", async () => {
  let handled!: (updateId: number) => void;
  const handledOnce = new Promise<number>((resolve) => (handled = resolve));
  const bot = new NativeBot({
    config: {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      webhookSecret: "secret",
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    coordination: {
      backend: new MemoryCoordinationBackend(),
      nodeId: "native-shared",
      sharedQueue: new MemorySharedQueueBackend(),
      sharedQueueDrainIntervalMs: 5,
    },
  });
  bot.on("message", (_context, update) => handled(update.update_id));
  try {
    await bot.start();
    const address = bot.address;
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/hook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "secret",
      },
      body: JSON.stringify({
        update_id: 501,
        message: { message_id: 501, text: "hello" },
      }),
    });
    assert.equal(response.status, 202);
    assert.equal(await handledOnce, 501);
  } finally {
    await bot.stop();
  }
});

test("interval scheduler starts once and awaits active work during stop", async () => {
  const scheduler = new IntervalScheduler();
  scheduler.add({ everyMs: 0, run: () => assert.fail("invalid task ran") });
  let calls = 0;
  let release!: () => void;
  let began!: () => void;
  const started = new Promise<void>((resolve) => (began = resolve));
  const blocker = new Promise<void>((resolve) => (release = resolve));
  scheduler.add({
    everyMs: 5,
    run: async () => {
      calls++;
      began();
      await blocker;
    },
  });
  const parent = new AbortController();
  scheduler.start(parent.signal);
  scheduler.start();
  await started;
  let stopped = false;
  parent.abort();
  const stopping = scheduler.stop().then(() => (stopped = true));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(calls, 1);
});

test("BotRuntime owns scheduled task lifecycle and awaits callback shutdown", async () => {
  let began!: () => void;
  const started = new Promise<void>((resolve) => (began = resolve));
  let callbackFinished = false;
  let taskSignal: AbortSignal | undefined;
  const runtime = new BotRuntime(
    {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
    async () => {},
  );
  runtime.schedule({
    everyMs: 5,
    run: async (signal) => {
      taskSignal = signal;
      began();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      callbackFinished = true;
    },
  });
  try {
    await runtime.start();
    await started;
    assert.throws(
      () => runtime.schedule({ everyMs: 1, run: () => {} }),
      /before runtime start/,
    );
    await runtime.stop();
    assert.equal(taskSignal?.aborted, true);
    assert.equal(callbackFinished, true);
  } finally {
    await runtime.stop();
  }
});

test("NativeBot.every forwards callbacks to its managed runtime", async () => {
  let began!: () => void;
  const started = new Promise<void>((resolve) => (began = resolve));
  const bot = new NativeBot({
    config: {
      token: "test-token",
      listenHost: "127.0.0.1",
      listenPort: 0,
      webhookPath: "/hook",
      queueCapacity: 10,
      workers: 1,
      healthPath: "/health",
      readyPath: "/ready",
      metricsPath: "/metrics",
    },
  }).every(5, () => began());
  try {
    await bot.start();
    await Promise.race([
      started,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("scheduled callback timed out")),
          1000,
        ),
      ),
    ]);
  } finally {
    await bot.stop();
  }
});
