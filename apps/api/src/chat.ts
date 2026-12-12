import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import { tx, type DB } from './db.ts';
import type { Embedder } from './embed.ts';
import type { LLM } from './llm.ts';
import { retrieve } from './retrieve.ts';
import { SYSTEM_PROMPT, buildUserMessage, verify, type FinalAnswer } from './answer.ts';

export type AskResult = { turnId: string; answerId: string; question: string; answer: FinalAnswer; standalone: string };

export async function ask(db: DB, llm: LLM, embedder: Embedder | null,
  o: { userId: string; conversationId: string; question: string; docIds?: string[] }): Promise<AskResult> {
  // Only previous USER questions feed query rewriting, so old answers (including superseded versions) never leak in.
  const prior = db.prepare(`SELECT role, content FROM messages WHERE conversation_id = ? AND user_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 4`)
    .all(o.conversationId, o.userId) as Array<{ role: string; content: string }>;
  const history = prior.reverse().map((m) => `${m.role}: ${m.content.slice(0, 400)}`).join('\n');
  const standalone = history ? await llm.condense(history, o.question) : o.question;

  const r = await retrieve(db, embedder, { userId: o.userId, query: standalone, docIds: o.docIds, k: config.topK });
  const noEvidence = !r.hits.length || (r.bm25Count === 0 && (r.topDense === null || r.topDense < config.minDense));
  let answer: FinalAnswer;
  if (noEvidence) answer = { abstained: true, reason: 'no_match', claims: [], citations: [], dropped: 0 };
  else answer = verify(await llm.answer(SYSTEM_PROMPT, buildUserMessage(standalone, r.hits)), r.hits);

  const turnId = randomUUID(), answerId = randomUUID(), now = Date.now();
  tx(db, () => {
    const docIds = [...new Set(answer.citations.map((c) => c.documentId))];
    // If a cited document was deleted while the LLM call was in flight, do not persist its passage.
    if (docIds.some((d) => !db.prepare('SELECT 1 FROM documents WHERE id = ? AND user_id = ?').get(d, o.userId))) {
      answer = { abstained: true, reason: 'no_match', claims: [], citations: [], dropped: 0 };
    }
    const text = answer.abstained ? '' : answer.claims.map((c) => `${c.text} ${c.cites.map((n) => `[${n}]`).join('')}`).join(' ');
    db.prepare('INSERT INTO messages (id,conversation_id,user_id,turn_id,role,content,payload,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(randomUUID(), o.conversationId, o.userId, turnId, 'user', o.question, null, now);
    db.prepare('INSERT INTO messages (id,conversation_id,user_id,turn_id,role,content,payload,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(answerId, o.conversationId, o.userId, turnId, 'assistant', text, JSON.stringify(answer), now + 1);
    for (const d of new Set(answer.citations.map((c) => c.documentId)))
      db.prepare('INSERT INTO message_docs (message_id, document_id) VALUES (?,?)').run(answerId, d);
  });
  return { turnId, answerId, question: o.question, answer, standalone };
}
