# DocChat: chat with your documents (RAG, built from scratch)

Sign up, upload PDF / DOCX / TXT / MD, ask questions. Every answer is built from your documents only, cites the exact passage (document, version, page), and says "I don't know" when the documents don't contain the answer.

> **Verification status.** `npm install`, `npm run typecheck`, `npm run build -w apps/web`, and all 16 tests in `npm test` (including Express HTTP route, auth, upload, chat, delete, and layout/table tests) **pass**. `tsx` worker execution and `pdfjs-dist` / `mammoth` module imports were verified, while real multi-page PDF/DOCX files, the live Anthropic call, and downloading the local `bge-small` embedding model have **not** been run against external files/network yet.

## Run it

Requires **Node ≥ 22.13** (uses the built-in `node:sqlite`; no native modules to compile).

```bash
npm install
cp .env.example apps/api/.env      # set ANTHROPIC_API_KEY, OPENROUTER_API_KEY, or OPENAI_API_KEY
npm run dev                        # web http://localhost:3000, api http://localhost:4000
```
Production-style: `npm start` (builds the web app, runs both). Tests: `npm test`.

- Keyless demo: `LLM_PROVIDER=mock npm run dev` (answers with the best-matching sentence; for UI testing only).
- Use `http://localhost:3000` exactly (not `127.0.0.1`); see CORS below.
- Embeddings: `EMBEDDINGS=local` (default, downloads a ~35 MB model on first start), `voyage` (needs `VOYAGE_API_KEY`) or `none` (keyword search only).

## How it works

```
upload → sniff type (magic bytes) → parse in isolated child process (timeout, memory cap)
       → PDF: positioned text → lines → paragraphs + markdown tables (layout.ts)
       → chunk (≈1000 chars, tables kept whole, header row repeated on split)
       → embed + FTS5 index → atomically swap in as the document's current version
ask    → (rewrite follow-up as standalone query) → hybrid retrieval, scoped to this user's
         CURRENT versions: BM25 (FTS5) + cosine, fused with RRF → top 8 passages
       → Claude, forced tool call → claims, each with an exact supporting quote
       → server verifies every quote really occurs in the cited passage; unverified claims are dropped
       → nothing left? answer is "I can't find this" instead of a guess
```

### How each early-user concern is handled

| Concern | What the code does |
|---|---|
| Wrong answer worse than none; show sources | Answer must be claims + verbatim quotes; `verify()` in `answer.ts` drops any claim whose quote isn't in the cited chunk. Abstains on no evidence, model says unanswerable, or nothing verifies. UI shows document, version, page and highlighted passage. Not streamed on purpose: text appears only after verification. |
| Private documents | Every query filters on `user_id` (retrieval, list, delete, chat). Session cookie is httpOnly + SameSite=Lax, only a SHA-256 of the token is stored, Origin check on writes, bcrypt passwords, rate limits. Prompts contain only the asking user's passages. Isolation test in `test/core.test.ts`. |
| Newer versions | Uploading a same-named file asks "new version or separate doc?" (server returns 409 `NAME_EXISTS`; identical content is rejected). When the new version finishes, the old version's chunks are **deleted in the same transaction**, so they cannot be retrieved. If the new version fails, the old stays current. Old chat answers are flagged "from an older version". |
| Long PDFs with tables | pdfjs text items → line grouping → column ranges from x-intervals → markdown tables; tables are never split mid-row-group and repeat their header. Pages with no text layer are reported (no OCR). |
| Documents by others | Parsed in a worker with a timeout and memory cap; type checked by magic bytes; size/page/chunk limits. Text is treated as untrusted data: tagged, delimiters escaped, model has no tools besides "submit answer", output is schema-validated, rendered as plain text (no markdown/links, so no image-URL exfiltration). Upload shows warnings if text looks like AI instructions. |
| Delete means gone | Single transaction removes chunks, FTS rows, versions, and every chat turn that cited the doc. `secure_delete` overwrites freed pages and the WAL is checkpointed/truncated. A test scans the database file bytes for a deleted secret. Original files are never stored, only extracted text. |

## Decisions and trade-offs

- **SQLite (`node:sqlite`) + brute-force cosine per user.** One file, nothing to install, FTS5 built in. Per-user scans are fine up to tens of thousands of chunks; beyond that, move to Postgres + pgvector. Chosen over `better-sqlite3` to avoid native builds.
- **Hybrid search.** BM25 catches exact terms (clause numbers, SKUs, names) that embeddings miss; embeddings catch paraphrase. If the embedding model can't load, the app still works on keywords.
- **Quote verification instead of trusting the model.** Cheap and catches fabricated numbers. It proves the quote exists, not that the claim follows from it (see risks).
- **Old versions are destroyed, not archived.** Simplest way to guarantee they never answer. Cost: no rollback.
- **No original-file storage.** Smaller attack surface, deletion is simpler. Cost: can't re-index on a model change (re-upload) or show the original page.
- **One ingest at a time, in-process queue.** Bounded memory; throughput is low. Interrupted jobs are marked failed on restart.
- **Next.js calls the API directly (CORS + cookie)** rather than proxying through rewrites, to avoid proxy body-size limits on large uploads.

## Not built (and why)

OCR for scanned PDFs (heavy; reported clearly instead) · email verification and password reset (needs email infra) · sharing/teams · streaming · encryption at rest (use disk-level encryption) · multi-column / multi-line-cell table fidelity · headers/footers stripping · image/chart understanding · Postgres/pgvector · background job queue · account deletion UI (endpoint exists: `DELETE /api/auth/account`) · admin/audit tooling.

## Biggest risks of the product

1. **Plausible-but-wrong answers.** A real quote can be misread or applied to the wrong entity. Mitigation is citations + abstention, but users must still check high-stakes answers.
2. **Silent table errors.** A misaligned column yields a confident wrong number with a real-looking citation. Highest-risk area for contracts/finance docs.
3. **Prompt injection from uploaded documents.** Mitigated, not solved. Impact is limited because the model has no tools and the output can only be text shown to the same user.
4. **Third-party data flow.** Passages go to the configured LLM provider (Anthropic, OpenRouter, or OpenAI; plus Voyage if enabled). Must be disclosed; "nobody else sees it" is not literally true without that disclosure.
5. **Deletion guarantees stop at our boundary** (provider logs, backups, disk snapshots).
6. **Scale/ops:** single-node SQLite, in-process queue, no email verification, account enumeration on signup.

## Tests

`npm test` (Node's built-in runner, no extra deps). Covers: table extraction, wrapped cells and column alignment, chunk size limits, heading splits and table header repetition, tenant isolation, grounded answer and abstention, hallucinated-quote rejection, version replacement and failed-version rollback, deletion (rows, FTS, chat turns, mid-flight delete guard, raw file bytes), dense retrieval scoping, FTS query sanitising, worker parse + timeout, and Express HTTP route smoke tests (signup, origin/CSRF guard, upload, chat, delete). **Not covered:** interactive browser UI, real PDFs/DOCX files, live Anthropic API, local `bge-small` model download.

## Known issues and fixes

Everything below is a place this code may break on first run. In rough order of likelihood.

| # | Symptom | Likely cause | Fix |
|---|---|---|---|
| 1 | `npm install` fails or a version doesn't exist | Version ranges were written without registry access | Loosen in `apps/*/package.json` (e.g. `npm i @anthropic-ai/sdk@latest -w apps/api`), re-run. |
| 2 | `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite` or flag error | Node < 22.13 | Upgrade Node (`nvm install 22`). The "SQLite is an experimental feature" warning is harmless. |
| 3 | API exits: `*_API_KEY is not set` | No key in `apps/api/.env` | Set `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, or `LLM_PROVIDER=mock`. |
| 4 | Browser shows `Bad origin` (403) or CORS errors | Opened `127.0.0.1:3000`, or non-default ports/hosts | Open `http://localhost:3000`. Otherwise set `APP_ORIGIN` (api) and `NEXT_PUBLIC_API_URL` (web) to match. |
| 5 | Sign-in succeeds, next request 401 | Cookie not stored: web and API on different *sites*, or `COOKIE_SECURE=true` over http | Serve both under one registrable domain, or put a reverse proxy in front on one origin. Leave `COOKIE_SECURE` unset locally. |
| 6 | Upload stays "failed": `Unknown file extension ".ts"` / worker error | Child parser process couldn't strip `.ts` on older Node | Upgrade to Node ≥ 22.18, or set `PARSE_IN_WORKER=false` (loses timeout isolation). |
| 7 | PDF upload fails: module/entry error from `pdfjs-dist` | Different major version layout | Keep `pdfjs-dist@4`. In `ingest/parse.ts` the import is `pdfjs-dist/legacy/build/pdf.mjs`; adjust if your version differs. Warnings about `DOMMatrix`/canvas/standard fonts are harmless for text extraction. |
| 8 | Embedding model never loads; log says falling back to keyword-only | No access to huggingface.co | Allow it, or `EMBEDDINGS=voyage` + key, or accept keyword-only (`none`). Documents ingested keyword-only get no vectors later; re-upload after fixing. |
| 9 | Many answers "couldn't verify" though the info is present | Model paraphrased the quote, or PDF text has odd spacing/hyphenation | Check API log; loosen `norm()` in `answer.ts` (e.g. strip all non-alphanumerics before comparing); lower temperature is already 0. |
| 10 | Answers abstain on clearly relevant questions | Gate too strict | Lower `MIN_DENSE` (default 0.45; bge-small scores are compressed, so tune on real docs). |
| 11 | Table rows merged/split or columns shifted | Heuristic in `ingest/layout.ts`: gap factor `1.6`, multi-line cells, two-column prose mistaken for a table | Tune the factor; for important docs consider a vision-model extraction pass per page. |
| 12 | "No readable text found… scanned document" | Image-only PDF | Not supported (no OCR). Run OCR first (e.g. `ocrmypdf`) and re-upload. |
| 13 | `npm run typecheck` reports errors | Types were never compiled here | Most likely in `ingest/parse.ts` (pdfjs types, already `@ts-ignore`d), `app.ts` (Express/multer types), `llm.ts` (SDK types). Fix per message; runtime uses `tsx` and ignores types. |
| 14 | 429 responses | Rate limits (10/min auth, 20/min chat and uploads) | Raise in `app.ts`. |
| 15 | `next build` fails on Tailwind/PostCSS | Tailwind v4 needs `@tailwindcss/postcss` | Already configured; ensure installed. If you prefer v3, swap config and `globals.css` directives. |
| 16 | Large upload fails | Limit is 25 MB / 400 pages | `MAX_FILE_MB`, `MAX_PAGES`. |
| 17 | Answers feel off after switching embedding provider | Vectors from different models are ignored (matched by `emb_model`) | Re-upload documents. |

## Layout

```
apps/api/src  config · db (schema, hard delete) · auth · app (routes) · chat · retrieve · answer (prompt + verify)
              llm · embed · ingest/{parse,layout,chunk,scan,pipeline,parseWorker}
apps/api/test core.test.ts, layout.test.ts
apps/web      app/ (page, layout) · components/ (AuthForm, DocsPanel, Chat) · lib/api.ts
CLAUDE.md · AI_NOTES.md
```
