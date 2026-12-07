# Model configuration over MCP

Change the model, the role catalog and the reasoning variant through MCP. No
hand-editing `conductor.json`, no editing the provider config, no restart.

## Tools

| Tool | What it does |
|---|---|
| `conductor_models_catalog` | Live catalog: provider, id, label, context, variants, plus current roles |
| `conductor_models_get` | Same, plus health and the resolved runtime model |
| `conductor_models_validate` | Validate one reference and variant without writing anything |
| `conductor_models_set` | Validate, write `conductor.json` atomically, audit `models.changed` |

## Examples

Validate the DeepSeek model and the `high` variant:

```json
{
  "name": "conductor_models_validate",
  "arguments": { "model": "opencode-go/deepseek-v4.1-flash", "variant": "high" }
}
```

Expected:

```json
{
  "valid": true,
  "id": "opencode-go/deepseek-v4.1-flash",
  "label": "DeepSeek V4.1 Flash 1017",
  "context": 1000000,
  "variants": ["low", "high", "max"],
  "reason": null,
  "closest": []
}
```

Set the execute role:

```json
{
  "name": "conductor_models_set",
  "arguments": {
    "role": "execute",
    "models": ["opencode-go/deepseek-v4.1-flash#high"],
    "actor": "operator"
  }
}
```

Set the runtime model without touching a role:

```json
{
  "name": "conductor_models_set",
  "arguments": {
    "runtimeModel": "opencode-go/deepseek-v4.1-flash#high",
    "actor": "operator"
  }
}
```

Set a role and the runtime model in one call:

```json
{
  "name": "conductor_models_set",
  "arguments": {
    "role": "plan",
    "models": ["opencode-go/deepseek-v4.1-flash#high"],
    "runtimeModel": "opencode-go/deepseek-v4.1-flash#high",
    "actor": "operator"
  }
}
```

## Approval

A persisted change is destructive. The first call without a token returns
`approval_required` with an `approvalId`. Approve it through the approval
channel, then retry the same call with `approvalToken`.

Calls on a Conductor with no `configPath` (test or embedded use) change only the
running process and need no token.

## Validation rules

- The model must exist in the live catalog. An unknown id returns
  `unknown model` plus the closest ids.
- A variant must be one the model offers. `high` on a model with only `low` and
  `max` is refused.
- A SubQ model is refused unless `allowSubq: true` is passed explicitly.
- An unknown role is refused.
- Validation runs for every entry before anything is written, so a batch is all
  or nothing.

## What the write does

- Reads the current `conductor.json`.
- Changes only `models.roles.<role>` and/or `runtime.t3code.model`.
- Writes a temp file in the same directory, fsyncs it, then renames it. A reader
  never sees a half-written config.
- Leaves every unrelated key untouched, including formatting of the rest of the
  document (two-space JSON).
- Writes a `models.changed` audit row with the full before and after objects.

## Where the catalog comes from

`createModelCatalog(config)` returns a live source for a `t3code` runtime:

1. If `runtime.t3code.mcpUrl` is set, a `FallbackCatalogSource` tries the T3 MCP
   endpoint first (`orchestrator_capabilities` with a five-minute read token
   minted by `t3 auth session issue`).
2. It then falls back to `OpencodeCatalogSource`: `opencode models` for the live
   id list, enriched with labels, context and reasoning variants from
   models.dev.

On this machine the OpenCode source returns 376 models, including
`opencode-go/deepseek-v4.1-flash` with label `DeepSeek V4.1 Flash 1017`, context
1,000,000 and variants `low`, `high`, `max`. That is the same model the OpenCode
Go console lists.

If every source fails, `live.available` is `false` and `live.error` says why. A
write is refused while the catalog is unavailable, so an unvalidated model never
reaches the file.

Tests inject a `StaticModelCatalog`, which is the only hard-coded list in the
system and never runs in production.
