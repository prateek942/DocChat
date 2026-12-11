# CLAUDE.md: rules used while building DocChat

## Product rules (never trade away)
- A wrong answer is worse than no answer. Every claim needs a verbatim quote that `verify()` confirms exists in the cited chunk. Abstain rather than guess.
- Every DB query touching user data filters by `user_id`. Retrieval additionally requires `versions.is_current = 1 AND status = 'ready'`.
- Uploaded text is untrusted data. Never put it in the system prompt, never render model output as markdown/HTML, never give the answering model tools.
- Deleting must remove chunks, FTS rows, versions, citing chat turns, and leave no bytes behind (secure_delete + WAL checkpoint).
- Prior assistant answers must never be fed into the answering prompt.

## Engineering rules
- TypeScript everywhere; Node >= 22.13; `node:sqlite`, no native modules.
- Pure logic (layout, chunk, verify, retrieve) stays free of framework imports so it can be tested with `node --test`.
- Relative imports use explicit `.ts` extensions; `import type` for types (required by Node's type stripping).
- Prefer the standard library, then existing deps, before adding a package. No secrets in the repo; config via env.
- Add tests for security/correctness properties, not glue. Extend `test/core.test.ts`.
- Say what is unverified. Do not claim something works unless it was run.
