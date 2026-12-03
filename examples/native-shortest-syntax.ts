import { createBot } from "lazygram";

const bot = createBot();

bot.route("/start", (ctx) =>
  ctx.send("Welcome to lazygram!", ["HTML", "mute"]),
);
bot.route("hello", (ctx) => ctx.reply("Hello back"));
bot.route("callback_query:yes", async (ctx) => {
  await ctx.call("callback_query", "Received");
  await ctx.send("Confirmed; response {data}");
});
bot.route("inline_query", (ctx) => ctx.call("inline_query", []));
bot.route("/photo", (ctx) =>
  ctx.call("photo", "./assets/photo.jpg", "A local photo"),
);
bot.route("/poll", (ctx) => ctx.call("poll", "Tea?", ["Green", "Black"]));
bot.route("/location", (ctx) => ctx.call("location", 16.8409, 96.1735));
bot.route("/album", (ctx) =>
  ctx.sendAlbum([
    { type: "photo", media: "https://example.com/a.jpg" },
    { type: "video", media: "BAACAg" },
  ]),
);
bot.route("/keyboard", (ctx) =>
  ctx.send("Choose", [
    ["Yes", "yes"],
    ["No", "no"],
  ]),
);
bot.route("/pin", (ctx) => ctx.send("Pinned announcement", ["pin", "HTML"]));
bot.route("/reply", (ctx) => ctx.call("reply", "Reply to {message_id}"));
bot.route("/forward", (ctx) => ctx.call("forward"));
bot.route("/copy", (ctx) => ctx.call("copy"));
bot.route("/sequence", async (ctx) =>
  ctx.actions([
    {
      method: "sendMessage",
      params: {
        chat_id: (ctx.update.message as { chat: { id: number } }).chat.id,
        text: "First",
      },
    },
    {
      method: "sendLocation",
      params: {
        chat_id: (ctx.update.message as { chat: { id: number } }).chat.id,
        latitude: 16.8409,
        longitude: 96.1735,
      },
    },
  ]),
);

// Context helpers expand bounded update placeholders automatically.
bot.route("/echo", (ctx) => ctx.send("You said {text} in chat {chat_id}"));

export default bot;
