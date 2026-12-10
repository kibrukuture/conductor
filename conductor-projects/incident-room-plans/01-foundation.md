```json
{
  "title": "Foundation: Next.js shell, SQLite schema and seed",
  "goal": "Create a runnable Next.js App Router project with SQLite, migrations, seed data, a health endpoint and a gate command.",
  "steps": [
    {
      "key": "scaffold",
      "title": "Scaffold the Next.js app",
      "description": "Create package.json, tsconfig.json, next.config.ts, app/layout.tsx and app/page.tsx. Use Next.js App Router, React and TypeScript. The home page must say Incident Room and link to /incidents and /services.",
      "acceptance": [
        {
          "kind": "file",
          "path": "package.json",
          "contains": "next"
        },
        {
          "kind": "file",
          "path": "app/page.tsx",
          "contains": "Incident Room"
        },
        {
          "kind": "command",
          "command": "bun install"
        }
      ]
    },
    {
      "key": "database",
      "title": "Add the SQLite schema and migration runner",
      "description": "Add lib/db.ts, lib/schema.sql and scripts/migrate.ts. Tables: services, incidents, incident_events, responders, assignments, action_items, postmortems. Use better-sqlite3 and a local data/incident-room.db path.",
      "acceptance": [
        {
          "kind": "file",
          "path": "lib/schema.sql",
          "contains": "CREATE TABLE incidents"
        },
        {
          "kind": "command",
          "command": "bun run db:migrate"
        }
      ],
      "dependsOn": [
        "scaffold"
      ]
    },
    {
      "key": "seed",
      "title": "Seed a small realistic data set",
      "description": "Add scripts/seed.ts and scripts/db-check.ts. Seed three services and two incidents with events. db-check must fail when the seed is missing.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run db:seed"
        },
        {
          "kind": "command",
          "command": "bun run db:check"
        }
      ],
      "dependsOn": [
        "database"
      ]
    },
    {
      "key": "shell",
      "title": "Add the app shell and health endpoint",
      "description": "Add app/incidents/page.tsx, app/services/page.tsx and app/api/health/route.ts. The pages may show placeholder tables, but the routes must render and the health route must return status ok and the database path.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run build"
        },
        {
          "kind": "command",
          "command": "bun test"
        }
      ],
      "dependsOn": [
        "scaffold"
      ]
    },
    {
      "key": "gate",
      "title": "Add the project gate command",
      "description": "Add package scripts test, build and gate. gate runs the tests and the production build. Add test/smoke.test.ts that imports the health handler and checks the response shape.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run gate"
        },
        {
          "kind": "file",
          "path": "package.json",
          "contains": "\"gate\""
        }
      ],
      "dependsOn": [
        "shell",
        "seed"
      ]
    }
  ]
}
```
