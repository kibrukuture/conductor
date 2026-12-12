---

name: sqlite-migrations
description: Changing the Conductor database schema. Use when adding a table, column, index or migration.
---

# SQLite migrations

- Migrations are append-only: add the next numbered entry to `MIGRATIONS` in `src/db.ts`. Never edit an applied migration.
- One migration, one purpose. Name it after the change (`plan_final_gate`, `campaigns`).
- Every table has `created_at` and `updated_at` (epoch ms, UTC).
- Every foreign key column gets an index. Every dedupe column is unique.
- Status columns get a CHECK constraint listing every state.
- JSON columns are TEXT with `CHECK (json_valid(...))`.
- Add a partial unique index when a rule only applies to some rows:

```sql
CREATE UNIQUE INDEX ux_leases_active_session ON leases(session_id) WHERE released_at IS NULL;
```

- New columns on existing tables need a default, or must be nullable.
- Write a test that opens an existing database and applies the new migration.
- Query hot paths with `EXPLAIN QUERY PLAN`, and keep large payloads out of the database (store a path and a hash).
