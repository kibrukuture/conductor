---

name: research-first
description: Researching an unknown API, unknown error, version or compatibility question, external outage or dependency behaviour before writing code. Use when the answer is a fact you do not have.
---

# Research first

- If the step depends on an unknown API, unknown error, version or compatibility question, external outage, library upgrade or a dependency's behaviour, read the primary source before changing code.
- Use your own tools: vendor documentation, changelog, the issue tracker, the status page. A blog or a remembered answer is a lead, not a source.
- Cite the URL you actually read and the sentence that supports the claim.
- Save the record to `.conductor/research/<step-key>.json`: question, triggers, sources (url, title, excerpt, accessedAt) and findings.
- A citation without an excerpt cannot be re-checked; it is not evidence.
- If the source disagrees with your plan, change the plan. Do not build on a remembered version or signature.
