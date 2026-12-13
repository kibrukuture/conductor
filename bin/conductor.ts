#!/usr/bin/env -S bun --config=/dev/null --no-env-file
// Bun reads bunfig.toml and .env from the folder it is started in, and that is a
// project's folder: without these two flags its code would run in here.
import { main } from "#src/app/cli.ts";

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
