#!/usr/bin/env bun
import { main } from "#src/app/cli.ts";

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
