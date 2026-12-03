# TypeScript examples

[`shortest-syntax-bot.ts`](shortest-syntax-bot.ts) is raw shortest-syntax DSL, not TypeScript wrapper code. The TypeScript CLI recognizes `.ts`/`.tsx` sources and automatically dispatches raw DSL without imports or module boilerplate.

To check the parser syntax without a token or Telegram network request:

```sh
npm run build
node --input-type=module -e 'import { readFileSync } from "node:fs"; import { parseShortestSyntax } from "./dist/src/shortest.js"; parseShortestSyntax(readFileSync("examples/shortest-syntax-bot.ts", "utf8")); console.log("DSL parse OK");'
```

For intentional runtime use, run `TELEGRAM_BOT_TOKEN=... ./node_modules/.bin/ll-ts ./examples/shortest-syntax-bot.ts`. This starts polling and may perform Telegram API calls; it is not a check command.
