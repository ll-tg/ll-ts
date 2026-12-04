#!/usr/bin/env node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { configFromEnv, loadConfig } from "./config.js";
import { BotRuntime } from "./runtime.js";
import { createShortestBot, looksLikeShortestSyntax } from "./shortest.js";
import { fetchSchema, installApiSchema, schemaMethods } from "./schema.js";

type RunnableBot = {
  start: () => void | Promise<void>;
  stop?: () => void | Promise<void>;
};

async function runTypeScriptEntrypoint(entrypoint: string): Promise<void> {
  installApiSchema(await fetchSchema());
  const sourcePath = resolve(entrypoint);
  const source = await readFile(sourcePath, "utf8");
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      sourceMap: true,
      inlineSources: true,
    },
    fileName: sourcePath,
    reportDiagnostics: true,
  });
  const errors = (result.diagnostics ?? []).filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length)
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext(errors, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => process.cwd(),
        getNewLine: () => "\n",
      }),
    );

  const temporaryDirectory = await mkdtemp(`${tmpdir()}/ll-ts-entry-`);
  // Keep the compiled module beside the source so package and relative module
  // resolution use the entrypoint's project context rather than /tmp.
  const compiledPath = resolve(
    dirname(sourcePath),
    `.ll-ts-${basename(sourcePath).replace(/\.tsx?$/, "")}-${randomUUID()}.mjs`,
  );
  const wrapperPath = resolve(temporaryDirectory, "launcher.mjs");
  const frameworkUrl = new URL("./index.js", import.meta.url).href;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(compiledPath, { force: true });
    await rm(temporaryDirectory, { recursive: true, force: true });
  };
  try {
    await writeFile(compiledPath, result.outputText, {
      encoding: "utf8",
      flag: "wx",
    });
    await writeFile(
      wrapperPath,
      `import * as framework from ${JSON.stringify(frameworkUrl)};\n` +
        `globalThis.lazygram = framework;\n` +
        `export const entry = await import(${JSON.stringify(pathToFileURL(compiledPath).href)});\n`,
      "utf8",
    );
    const { entry } = await import(pathToFileURL(wrapperPath).href);
    const bot = (entry.bot ?? entry.default) as RunnableBot | undefined;
    if (!bot || typeof bot.start !== "function")
      throw new Error(
        `TypeScript entrypoint ${sourcePath} must export a bot with start() as its default export or named "bot" export.`,
      );

    await bot.start();
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await bot.stop?.();
        await cleanup();
        process.exit(0);
      } catch (error) {
        console.error("ll-ts bot shutdown failed:", error);
        await cleanup();
        process.exit(1);
      }
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    console.log(`ll-ts bot started: ${sourcePath}`);
  } finally {
    await cleanup();
  }
}

const cliArgs = process.argv.slice(2);
let configPath: string | undefined;
const positional: string[] = [];
for (let i = 0; i < cliArgs.length; i++) {
  const value = cliArgs[i]!;
  if (value === "--config") {
    configPath = cliArgs[++i];
    if (!configPath)
      throw new Error("--config requires a JSON or TOML configuration path");
  } else if (!value.startsWith("--")) positional.push(value);
  else throw new Error(`Unknown option: ${value}`);
}
const entrypoint = positional[0];
if (entrypoint && /\.tsx?$/.test(entrypoint)) {
  const source = await readFile(resolve(entrypoint), "utf8");
  if (looksLikeShortestSyntax(source)) {
    const config = configPath ? await loadConfig(configPath) : configFromEnv();
    const schema = await fetchSchema();
    installApiSchema(schema);
    const bot = createShortestBot(source, {
      config,
      methods: schemaMethods(schema),
    });
    if (!config.token) {
      console.error("Set TELEGRAM_BOT_TOKEN or provide --config <path>.");
      process.exit(2);
    }
    await bot.start(config);
    const shutdown = async () => {
      await bot.stop();
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    console.log(`ll-ts DSL bot started: ${resolve(entrypoint)}`);
  } else {
    await runTypeScriptEntrypoint(entrypoint);
  }
} else {
  const config = configPath
    ? await loadConfig(configPath)
    : await loadConfig(entrypoint);
  if (!config.token) {
    console.error("Set TELEGRAM_BOT_TOKEN or provide a JSON/TOML config path.");
    process.exit(2);
  }
  const runtime = new BotRuntime(config, async (update, ctx) => {
    const message = update.message as
      { chat?: { id?: number }; text?: string } | undefined;
    if (message?.chat?.id && message.text)
      await ctx.api.call("sendMessage", {
        chat_id: message.chat.id,
        text: `Echo: ${message.text}`,
      });
  });
  await runtime.start();
  console.log(`ll-ts listening on ${config.listenHost}:${config.listenPort}`);
  const shutdown = async () => {
    await runtime.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
