```json
{
  "title": "Hardening, end-to-end and final gate",
  "goal": "Prove the app end to end, make it accessible, add failure boundaries and finish with a clean gate.",
  "steps": [
    {
      "key": "e2e",
      "title": "Add Playwright end-to-end flows",
      "description": "Add Playwright with three flows: create an incident, transition it to resolved, and export the postmortem. Use the real SQLite test database.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run test:e2e"
        }
      ]
    },
    {
      "key": "a11y",
      "title": "Fix accessibility",
      "description": "Run axe on the board, detail and metrics pages. Fix contrast, labels, focus order and keyboard access. Add an automated accessibility test.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/a11y.test.ts"
        }
      ]
    },
    {
      "key": "hardening",
      "title": "Add failure boundaries and limits",
      "description": "Add app-level error and not-found boundaries, a request size limit on the event API and a simple in-memory rate limit. Add tests for each.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun test test/hardening.test.ts"
        }
      ],
      "dependsOn": [
        "e2e"
      ]
    },
    {
      "key": "docs",
      "title": "Write the runbook",
      "description": "Update README with install, migrate, seed, dev, test and the three operator flows. Include the database path and reset command.",
      "acceptance": [
        {
          "kind": "file",
          "path": "README.md",
          "contains": "Operator runbook"
        }
      ],
      "dependsOn": [
        "a11y"
      ]
    },
    {
      "key": "final",
      "title": "Run the final gate",
      "description": "Run bun run gate and bun run test:e2e. Both must pass.",
      "acceptance": [
        {
          "kind": "command",
          "command": "bun run gate"
        },
        {
          "kind": "command",
          "command": "bun run test:e2e"
        }
      ],
      "dependsOn": [
        "hardening",
        "docs"
      ]
    }
  ]
}
```
