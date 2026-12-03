import { BotRuntime, configFromEnv, type TelegramUpdate } from "lazygram";

const runtime = new BotRuntime(
  configFromEnv(),
  async (update: TelegramUpdate, ctx) => {
    const message = update.message as
      { chat?: { id?: number }; text?: string } | undefined;
    if (!message?.chat?.id) return;
    const text =
      message.text === "/start"
        ? "Hello from TypeScript"
        : `Echo: ${message.text ?? ""}`;
    await ctx.api.call("sendMessage", { chat_id: message.chat.id, text });
  },
);

export default {
  start: () => runtime.start(),
  stop: () => runtime.stop(),
};
