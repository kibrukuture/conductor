---

name: conductor-plan
description: Authoring a Conductor plan or acceptance criteria. Use when proposing steps, writing acceptance, or deciding how to verify a step.
---

# Conductor plans

- One step, one outcome. If a step has two deliverables, it is two steps.
- Every step has acceptance criteria that really run. Prefer a command that executes the thing: tests, a build, a container, a curl.
- A grep is not acceptance. It proves words, not behavior.
- Negative cases belong in acceptance: bad input must not crash, a missing file must be reported.
- Dependencies form a DAG. A step that needs another lists it in `dependsOn`.
- The last step re-runs the whole suite.
- Write the plan document first; the steps are its executable form.
- If a step cannot be verified, say so in its description instead of inventing a weak check.
