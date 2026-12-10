```json
{
  "title": "Incident lifecycle state machine",
  "goal": "Implement a guarded incident lifecycle with audit rows and concurrency-safe transitions.",
  "steps": [
    {
      "key": "domain",
      "title": "Write the lifecycle domain",
      "description": "Add lib/incidents/status.ts with the statuses triage, mitigating, resolved and postmortem, the allowed transition map, canTransition and transitionIncident. Add unit tests for every legal transition and every illegal one.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/incidents/status.test.ts"
        }
      ]
    },
    {
      "key": "audit",
      "title": "Persist transitions with an audit row",
      "description": "Add an incident_audit table migration. transitionIncident must write the incident status and the audit row in one transaction. Add tests that an illegal transition changes nothing.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/incidents/audit.test.ts"
        }
      ],
      "dependsOn": [
        "domain"
      ]
    },
    {
      "key": "concurrency",
      "title": "Protect concurrent transitions",
      "description": "Use a guarded update on the current status. Two concurrent transitions from the same status must produce one success and one conflict, never two audit rows.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/incidents/concurrency.test.ts"
        }
      ],
      "dependsOn": [
        "audit"
      ]
    },
    {
      "key": "api",
      "title": "Add the status API",
      "description": "Add app/api/incidents/[id]/status/route.ts. It accepts the next status, validates it, returns 409 for illegal transitions and 404 for a missing incident. Add route tests.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/api/status.test.ts"
        }
      ],
      "dependsOn": [
        "concurrency"
      ]
    },
    {
      "key": "gate",
      "title": "Run the lifecycle gate",
      "description": "Run the full project gate and fix every failure. No skipped tests.",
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
