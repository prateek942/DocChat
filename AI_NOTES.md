# AI setup and one place the AI was wrong

## Setup
- Tool: Claude (Sonnet 5.5) in an agentic coding session, one long conversation, no ready-made RAG template or "chat with your docs" library. `CLAUDE.md` holds the standing rules.
- Main prompt: the take-home brief, pasted verbatim, followed by "give me the code and the possible issues that can occur and how to fix it with proper documentation" after the sandbox turned out to block npm.
- Working method: write pure-logic modules first, run them with Node's built-in test runner, and only then write the layers that need packages that could not be installed.
- Product prompt to the answering model: `SYSTEM_PROMPT` in `apps/api/src/answer.ts`.

## Where the AI was wrong, and how it was caught
1. **A confident SQLite claim that was backwards.** While writing the FTS query I (the AI) assumed that aliasing `chunks_fts AS f` would break `chunks_fts MATCH ?` and rewrote the query to avoid the alias. Before recording this as a bug I ran a 10-line script against `node:sqlite`: the table-name form works with an alias, and it is the *alias* form (`f MATCH ?`) that fails. The rewrite was harmless but unnecessary; the lesson is that SQL dialect rules asserted from memory get checked with a throwaway script, not with a commit message.
2. **A scripted patch left a placeholder in code.** To make the Anthropic SDK import lazy I used a Python string-replace that produced `messages.create({ XX, temperature: 0, ...` in `llm.ts`. It was caught by printing the file region after the patch (before running anything) and fixed by hand. A test would not have caught it, because the real LLM path is never exercised without a key.
3. **Static imports made the code untestable.** The first test run failed to even load because `llm.ts` imported the SDK and `answer.ts` imported `zod` at module top level, and neither could be installed. The test failure exposed it; the fix (lazy import, hand-written validator) also removed a dependency and means mock mode needs no SDK.

4. **In-process worker thread crashed alongside `onnxruntime-node` on Windows (`0xC0000005`).** When running the app live for the first time, uploading a PDF caused `pdfjs-dist` inside `worker_threads` to access-violate and silently kill the API process while the UI swallowed polling errors (`processing…` forever). Moving parsing to an isolated child process (`child_process.fork`) and surfacing non-401 polling errors fixed it. Similarly, testing against `openrouter/free` exposed `<think>` tags, HTTP 200 `{ error }` payloads, and `tool_choice` rejections on free models, which we fixed with a plain-JSON fallback and `<think>` stripping in `llm.ts`.
