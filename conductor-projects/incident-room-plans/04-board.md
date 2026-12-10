```json
{
  "title": "Incident board UI",
  "goal": "Build the visual incident board: list, filters, severity, SLA countdown and detail timeline.",
  "steps": [
    {
      "key": "list",
      "title": "Build the incident list",
      "description": "Replace the placeholder /incidents page with a server-rendered list from SQLite. Show title, service, severity, status, owner and age. Add empty and database-error states.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/ui/list.test.tsx"
        },
        {
          "kind": "command",
          "command": "bun run build"
        }
      ]
    },
    {
      "key": "detail",
      "title": "Build the incident detail page",
      "description": "Add /incidents/[id]. Show the current status, severity, service, owner, timeline and the allowed transition buttons. A transition posts to the status API and refreshes.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/ui/detail.test.tsx"
        }
      ],
      "dependsOn": [
        "list"
      ]
    },
    {
      "key": "sla",
      "title": "Add the live SLA countdown",
      "description": "Add a client component that counts down from the incident SLA deadline. Pause the clock for resolved incidents. Add tests for running, paused and breached states.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/ui/sla.test.tsx"
        }
      ],
      "dependsOn": [
        "detail"
      ]
    },
    {
      "key": "filters",
      "title": "Add search and filters",
      "description": "Filter by status, severity and service, and search title and service. Keep the filters in the URL so a refresh preserves them. Add tests.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/ui/filters.test.tsx"
        }
      ],
      "dependsOn": [
        "list"
      ]
    },
    {
      "key": "gate",
      "title": "Run the UI gate",
      "description": "Run the full project gate and the production build.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run gate"
        }
      ],
      "dependsOn": [
        "sla",
        "filters"
      ]
    }
  ]
}
```
