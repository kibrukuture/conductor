import { EARLY_MIGRATIONS } from "#src/shared/migrations-early.ts";
import type { Migration } from "#src/shared/migrations-format.ts";
import { GRAPH_MIGRATIONS } from "#src/shared/migrations-graph.ts";
import { LATE_MIGRATIONS } from "#src/shared/migrations-late.ts";

export type { Migration } from "#src/shared/migrations-format.ts";

/** The append-only migration list, in version order. */
export const MIGRATIONS: Migration[] = [...EARLY_MIGRATIONS, ...LATE_MIGRATIONS, ...GRAPH_MIGRATIONS];
