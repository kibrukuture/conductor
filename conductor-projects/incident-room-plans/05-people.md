```json
{
  "title": "Responders, assignments and action items",
  "goal": "Add the people side of an incident: responders, ownership, action items and role permissions.",
  "steps": [
    {
      "key": "responders",
      "title": "Add responder records and API",
      "description": "Add a responders table, seed three people and add GET/POST /api/responders. Add tests for duplicate names and missing fields.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/people/responders.test.ts"
        }
      ]
    },
    {
      "key": "assignment",
      "title": "Assign and unassign a responder",
      "description": "Add assignments with an incident id, responder id and assigned_at. A responder can hold at most one active incident. Add tests for assignment, reassignment and release.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/people/assignment.test.ts"
        }
      ],
      "dependsOn": [
        "responders"
      ]
    },
    {
      "key": "actions",
      "title": "Add action items",
      "description": "Add action_items with owner, status and due date. Add API and UI on the detail page. Add tests for create, complete and overdue.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/people/actions.test.ts"
        }
      ],
      "dependsOn": [
        "assignment"
      ]
    },
    {
      "key": "permissions",
      "title": "Add role permissions",
      "description": "Add roles commander, responder and observer. Only a commander may resolve or open postmortem. Observers may read only. Add tests for every refusal.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/people/permissions.test.ts"
        }
      ],
      "dependsOn": [
        "actions"
      ]
    },
    {
      "key": "gate",
      "title": "Run the people gate",
      "description": "Run the full project gate.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run gate"
        }
      ],
      "dependsOn": [
        "permissions"
      ]
    }
  ]
}
```
