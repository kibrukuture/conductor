```json
{
  "title": "Postmortem export, metrics and search",
  "goal": "Turn finished incidents into a postmortem document, then add MTTR metrics and search.",
  "steps": [
    {
      "key": "export",
      "title": "Export a postmortem as Markdown",
      "description": "Add GET /api/incidents/[id]/postmortem.md. Include summary, timeline, responders and action items. Add a test for the exact section headings and for a missing incident.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/postmortem/export.test.ts"
        }
      ]
    },
    {
      "key": "metrics",
      "title": "Add MTTR and incident metrics",
      "description": "Add a metrics module and /api/metrics. Return incident counts by status and severity, MTTR and SLA breaches. Add tests with fixed timestamps.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/metrics/metrics.test.ts"
        }
      ],
      "dependsOn": [
        "export"
      ]
    },
    {
      "key": "dashboard",
      "title": "Add the metrics page",
      "description": "Add /metrics with counts, MTTR and a simple bar chart rendered from the API. Add empty and error states.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/ui/metrics.test.tsx"
        }
      ],
      "dependsOn": [
        "metrics"
      ]
    },
    {
      "key": "search",
      "title": "Add cross-incident search",
      "description": "Search incident titles and timeline messages. Use SQLite FTS or a guarded LIKE query. Add tests for ranking and empty results.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/search.test.ts"
        }
      ],
      "dependsOn": [
        "metrics"
      ]
    },
    {
      "key": "gate",
      "title": "Run the postmortem gate",
      "description": "Run the full project gate and the production build.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run gate"
        }
      ],
      "dependsOn": [
        "dashboard",
        "search"
      ]
    }
  ]
}
```
