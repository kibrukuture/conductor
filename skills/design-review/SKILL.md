---

name: design-review
description: Reviewing a UI or product design change, or writing a design verdict. Use when a step touches an interface, layout, styling, copy or a user flow.
---

# Design review

- Review the rendered screen, never the diff alone. A screenshot at a fixed viewport is the minimum; a short recording for anything that moves.
- The verifier reports one finding per section, and a missing section fails: hierarchy, spacing, typography, contrast, empty, loading, error, accessibility, motion.
- Hierarchy: one primary action per screen, and the eye lands on it first. Secondary actions are visibly quieter than the primary one.
- Spacing: one scale (4 or 8 px), consistent rhythm, aligned edges. Uneven spacing is a bug, not taste.
- Typography: at most two families, a clear scale, body line length 45 to 75 characters. No centered paragraphs longer than two lines.
- Contrast: WCAG AA at minimum, 4.5:1 for body text and 3:1 for large text and UI edges. Disabled controls still have to be readable.
- Empty: an empty state names the next action instead of showing a blank panel.
- Loading: something appears within 100 ms; a skeleton for content, a spinner only for actions. Never shift the layout when data arrives.
- Error: say what failed, why, and what to do next, and keep the user's input. A raw exception is not a message.
- Accessibility: keyboard reachable, visible focus, labels tied to inputs, one heading order, `prefers-reduced-motion` respected.
- Motion: purposeful and short, under 200 ms for state changes. Decorative animation is removed before review.
- Write the verdict as `{"pass": boolean, "reasons": string[], "findings": { "<section>": string }}` and pass only when every section has a real finding.
