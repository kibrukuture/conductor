---

name: visual-proof
description: Proving a UI change with visual evidence. Use when changing an interface, styling, layout, or anything a person sees.
---

# Visual proof

- A UI change ends with a visual artifact, never a claim from code: a screenshot per step, and a short recording when the plan completes.
- Capture with a real renderer (the running app, the browser, the VM), not a mock drawn by hand.
- Assert the image: non-blank pixels, the expected regions and colors, and for regressions a diff against the baseline.
- Keep the artifact path in the step's acceptance so the engine can check it: an `artifact` criterion with `mediaType` and `minBytes`.
- Prefer deterministic renders (fixed viewport, fixed data, fixed clock) over vibes. A flaky screenshot is not evidence.
- Pictures for agents, video for the owner: an agent reads images cheaply and deterministically, a human watches a 15 to 45 second clip once.
- On failure, capture before and after, because that is when the picture matters most.
