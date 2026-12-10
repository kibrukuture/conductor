```json
{
  "title": "Timeline ingestion with idempotency and ordering",
  "goal": "Make the incident timeline append-only, duplicate-safe and deterministic under late delivery.",
  "steps": [
    {
      "key": "schema",
      "title": "Add the timeline schema",
      "description": "Add an incident_events idempotency_key unique index and a sequence column. Add a migration and a test that the same key cannot insert twice.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/timeline/schema.test.ts"
        }
      ]
    },
    {
      "key": "ingest",
      "title": "Write the idempotent ingest function",
      "description": "Add lib/timeline/ingest.ts. It accepts an incident id, key, kind, message and occurred_at. A duplicate key returns the existing event and does not append. Add tests.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/timeline/ingest.test.ts"
        }
      ],
      "dependsOn": [
        "schema"
      ]
    },
    {
      "key": "order",
      "title": "Make ordering deterministic",
      "description": "Order by occurred_at then sequence. A late event is inserted in the correct display position without rewriting earlier events. Add tests for out-of-order delivery.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/timeline/order.test.ts"
        }
      ],
      "dependsOn": [
        "ingest"
      ]
    },
    {
      "key": "api",
      "title": "Add the events API",
      "description": "Add POST and GET app/api/incidents/[id]/events/route.ts. POST is idempotent by key. GET returns the ordered timeline. Add route tests and a concurrent duplicate test.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/api/events.test.ts"
        }
      ],
      "dependsOn": [
        "order"
      ]
    },
    {
      "key": "gate",
      "title": "Run the timeline gate",
      "description": "Run the full project gate and fix every failure.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run gate"
        }
      ],
      "dependsOn": [
        "api"
      ]
    }
  ]
}
```
