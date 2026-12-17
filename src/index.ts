#!/usr/bin/env bun

import { runCliWithHandlers } from "./app";

await runCliWithHandlers(async () => {
  const { main } = await import("./ui");
  await main();
});
