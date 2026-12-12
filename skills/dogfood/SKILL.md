---

name: dogfood
description: Exercising a change the way a user does before claiming it works. Use when a step adds a CLI command, HTTP route, MCP tool, UI screen, or an error path.
---

# Dogfood

- Dogfood means running the product, not the unit test that calls the same function. A green suite with an unexercised surface is not evidence.
- Name the surfaces the change touches before you start: CLI, HTTP, MCP, UI, error path. Exercise each one once, with the real process or wire.
- CLI: run the installed command, not the imported function. Check stdout, stderr and the exit code.
- HTTP: send a real request to a running server, including the unauthenticated case. Check the status, body and headers.
- MCP: call `tools/call` over the wire with the real arguments, not the handler directly. Check the JSON-RPC result and `isError`.
- UI: capture from a real renderer and assert the image. See the visual-proof skill; a screenshot from a mock is not a dogfood.
- Error path: bad input, missing file, expired token, unknown id. Assert the message and the non-zero exit or error code.
- Write `.conductor/dogfood/<step>.json` with each surface, the exact command or request, and what was observed. Another agent must be able to repeat it.
- Keep the proof short: one case per surface is enough to prove the wiring; the suite covers the matrix.
- Clean up what the run created: processes, ports, temp dirs and test data.
- When a surface cannot be exercised here, say so in the step description instead of claiming it. That is the honest fallback.
