import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, deleteDocument, type DB } from '../src/db.ts';
import { ingestVersion } from '../src/ingest/pipeline.ts';
import { ask } from '../src/chat.ts';
import { mockLLM } from '../src/llm.ts';
import { verify } from '../src/answer.ts';
import { retrieve, ftsQuery } from '../src/retrieve.ts';
import { config } from '../src/config.ts';
import type { Embedder } from '../src/embed.ts';

config.parseInWorker = false; // worker path is covered by the manual run (see README)

// Tiny deterministic embedder: bag-of-words hashed into 64 dims.
const fake: Embedder = {
  name: 'fake',
  async embed(texts) {
    return texts.map((t) => {
      const v = new Float32Array(64);
      for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) { let h = 0; for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0; v[h % 64] += 1; }
      const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1; return v.map((x) => x / n);
    });
  },
};
// ingestVersion uses getEmbedder(); with EMBEDDINGS=none it is keyword-only. Dense path is exercised via retrieve() below.
process.env.EMBEDDINGS = 'none'; config.embeddings = 'none';

function mkUser(db: DB, email = `${randomUUID()}@x.test`) {
  const id = randomUUID();
  db.prepare('INSERT INTO users (id,email,pw_hash,created_at) VALUES (?,?,?,?)').run(id, email, 'x', Date.now());
  return id;
}
async function upload(db: DB, userId: string, name: string, text: string, documentId?: string) {
  documentId ??= randomUUID();
  if (!db.prepare('SELECT 1 FROM documents WHERE id=?').get(documentId))
    db.prepare('INSERT INTO documents (id,user_id,name,name_key,created_at) VALUES (?,?,?,?,?)').run(documentId, userId, name, name.toLowerCase(), Date.now());
  const n = (db.prepare('SELECT COUNT(*) c FROM versions WHERE document_id=?').get(documentId) as any).c;
  const versionId = randomUUID();
  db.prepare(`INSERT INTO versions (id,document_id,user_id,version_no,filename,status,content_hash,created_at) VALUES (?,?,?,?,?,'processing',?,?)`)
    .run(versionId, documentId, userId, n + 1, name, randomUUID(), Date.now());
  await ingestVersion(db, { userId, documentId, versionId, docName: name, kind: 'text', buf: Buffer.from(text) });
  return { documentId, versionId };
}
const conv = (db: DB, userId: string) => { const id = randomUUID(); db.prepare('INSERT INTO conversations (id,user_id,title,created_at) VALUES (?,?,?,?)').run(id, userId, 't', Date.now()); return id; };

test('tenant isolation: another user never retrieves or sees my chunks', async () => {
  const db = openDb(':memory:');
  const a = mkUser(db), b = mkUser(db);
  await upload(db, a, 'lease.txt', 'The tenant must give ninety days written notice before termination of the lease.');
  const rb = await retrieve(db, null, { userId: b, query: 'termination notice days', k: 8 });
  assert.equal(rb.hits.length, 0);
  const ra = await retrieve(db, null, { userId: a, query: 'termination notice days', k: 8 });
  assert.equal(ra.hits.length, 1);
  // explicit docIds of another tenant do not bypass isolation
  const docA = (db.prepare('SELECT id FROM documents WHERE user_id=?').get(a) as any).id;
  assert.equal((await retrieve(db, null, { userId: b, query: 'termination notice', docIds: [docA], k: 8 })).hits.length, 0);
  assert.equal(deleteDocument(db, b, docA), false); // cannot delete someone else's doc
});

test('answer is grounded: citation carries doc, version and verified passage; unrelated question abstains', async () => {
  const db = openDb(':memory:'); const u = mkUser(db); const c = conv(db, u);
  await upload(db, u, 'policy.txt', 'Employees accrue twenty vacation days per year. Unused vacation days expire on March 31.');
  const r = await ask(db, mockLLM(), null, { userId: u, conversationId: c, question: 'How many vacation days do employees accrue per year?' });
  assert.equal(r.answer.abstained, false);
  if (!r.answer.abstained) { assert.match(r.answer.claims[0].text, /twenty vacation days/); assert.equal(r.answer.citations[0].documentName, 'policy.txt'); assert.equal(r.answer.citations[0].versionNo, 1); }
  const r2 = await ask(db, mockLLM(), null, { userId: u, conversationId: c, question: 'What is the capital of Australia?' });
  assert.equal(r2.answer.abstained, true);
});

test('verify drops claims whose quote is not in the cited source (hallucination guard)', () => {
  const hit = { chunkId: 'c1', documentId: 'd', documentName: 'n', versionNo: 1, pageStart: 2, pageEnd: 2, kind: 'text', heading: null, text: 'The penalty is 5% of the contract value.', bm25Rank: 1, dense: null, score: 1 };
  const v = verify({ answerable: true, claims: [
    { text: 'Penalty is 5%.', support: [{ source: 'S1', quote: 'The penalty is 5% of the contract value.' }] },
    { text: 'Penalty is 50%.', support: [{ source: 'S1', quote: 'The penalty is 50% of the contract value.' }] },
    { text: 'Made up.', support: [{ source: 'S9', quote: 'whatever text here' }] },
  ] }, [hit]);
  assert.equal(v.abstained, false); assert.equal(v.claims.length, 1); assert.equal(v.dropped, 2);
  const none = verify({ answerable: true, claims: [{ text: 'x', support: [{ source: 'S1', quote: 'not in the source at all' }] }] }, [hit]);
  assert.equal(none.abstained, true);
});

test('new version replaces old: old text is unretrievable and physically gone', async () => {
  const db = openDb(':memory:'); const u = mkUser(db); const c = conv(db, u);
  const { documentId } = await upload(db, u, 'rates.txt', 'The hourly rate is 40 dollars. Marker OLDVERSIONZEBRA.');
  await upload(db, u, 'rates.txt', 'The hourly rate is 55 dollars.', documentId);
  const r = await ask(db, mockLLM(), null, { userId: u, conversationId: c, question: 'What is the hourly rate?' });
  assert.equal(r.answer.abstained, false);
  if (!r.answer.abstained) { assert.match(r.answer.claims[0].text, /55/); assert.equal(r.answer.citations[0].versionNo, 2); }
  assert.equal((await retrieve(db, null, { userId: u, query: 'OLDVERSIONZEBRA', k: 5 })).hits.length, 0);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM chunks').get() as any).c, 1);
});

test('a failed new version leaves the old version current', async () => {
  const db = openDb(':memory:'); const u = mkUser(db);
  const { documentId } = await upload(db, u, 'a.txt', 'Alpha beta gamma delta epsilon.');
  const versionId = randomUUID();
  db.prepare(`INSERT INTO versions (id,document_id,user_id,version_no,filename,status,content_hash,created_at) VALUES (?,?,?,2,'a.txt','processing','h',?)`).run(versionId, documentId, u, Date.now());
  await ingestVersion(db, { userId: u, documentId, versionId, docName: 'a.txt', kind: 'text', buf: Buffer.from('   ') });
  assert.equal((db.prepare('SELECT status FROM versions WHERE id=?').get(versionId) as any).status, 'failed');
  assert.equal((await retrieve(db, null, { userId: u, query: 'alpha epsilon', k: 5 })).hits.length, 1);
});

test('delete: rows, FTS entries and citing chat turns are removed; bytes are not left in the db file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-')); const path = join(dir, 'app.db');
  const db = openDb(path); const u = mkUser(db); const c = conv(db, u);
  const { documentId } = await upload(db, u, 'secret.txt', 'The merger codename is QUOKKAPLATYPUS and closes on June 5 with a fee of 12 million.');
  await upload(db, u, 'other.txt', 'Office plants are watered every Tuesday by facilities staff.');
  const r = await ask(db, mockLLM(), null, { userId: u, conversationId: c, question: 'What is the merger codename and fee?' });
  assert.equal(r.answer.abstained, false);
  assert.equal(deleteDocument(db, u, documentId), true);
  const count = (sql: string, ...a: string[]) => (db.prepare(sql).get(...a) as any).c;
  assert.equal(count('SELECT COUNT(*) c FROM chunks WHERE document_id = ?', documentId), 0);
  assert.equal(count('SELECT COUNT(*) c FROM chunks_fts WHERE document_id = ?', documentId), 0);
  assert.equal(count('SELECT COUNT(*) c FROM versions WHERE document_id = ?', documentId), 0);
  assert.equal(count('SELECT COUNT(*) c FROM messages'), 0);
  assert.equal(count('SELECT COUNT(*) c FROM message_docs'), 0);
  assert.equal(count('SELECT COUNT(*) c FROM conversations'), 0);
  assert.equal(count('SELECT COUNT(*) c FROM chunks'), 1); // the other document survives
  assert.equal((await retrieve(db, null, { userId: u, query: 'QUOKKAPLATYPUS', k: 5 })).hits.length, 0);
  db.close();
  for (const f of readdirSync(dir)) assert.ok(!readFileSync(join(dir, f)).includes('QUOKKAPLATYPUS'), `marker found in ${f}`);
});

test('dense retrieval path ranks semantically similar chunk and is user-scoped', async () => {
  const db = openDb(':memory:'); const u = mkUser(db), other = mkUser(db);
  const text = 'Refunds are issued within fourteen days of the cancellation request.';
  const ins = async (uid: string) => {
    const documentId = randomUUID(), versionId = randomUUID(), id = randomUUID();
    db.prepare('INSERT INTO documents (id,user_id,name,name_key,created_at) VALUES (?,?,?,?,?)').run(documentId, uid, 'd', 'd', 1);
    db.prepare(`INSERT INTO versions (id,document_id,user_id,version_no,filename,status,content_hash,is_current,created_at) VALUES (?,?,?,1,'d','ready','h',1,1)`).run(versionId, documentId, uid);
    const [v] = await fake.embed([text], 'doc');
    db.prepare('INSERT INTO chunks (id,user_id,document_id,version_id,ord,kind,text,embedding,emb_model) VALUES (?,?,?,?,0,\'text\',?,?,?)').run(id, uid, documentId, versionId, text, new Uint8Array(v.buffer), 'fake');
  };
  await ins(u); await ins(other);
  const r = await retrieve(db, fake, { userId: u, query: 'refunds cancellation fourteen days', k: 5 });
  assert.equal(r.hits.length, 1); assert.ok((r.topDense ?? 0) > 0.5);
});

test('ftsQuery strips operators and stopwords', () => {
  assert.equal(ftsQuery('what is the "notice" period? NEAR(x) *'), '"notice" OR "period" OR "near"');
  assert.equal(ftsQuery('the of and'), null);
});

test('worker-thread parse path works and enforces its timeout', async () => {
  const { parseIsolated } = await import('../src/ingest/pipeline.ts');
  config.parseInWorker = true;
  try {
    const d = await parseIsolated('text', Buffer.from('# Title\n\nHello world paragraph.\n\n| a | b |\n| 1 | 2 |'));
    assert.equal(d.pages[0].blocks.length, 3);
    assert.equal(d.pages[0].blocks[2].kind, 'table');
    const old = config.parseTimeoutMs; config.parseTimeoutMs = 1;
    await assert.rejects(() => parseIsolated('text', Buffer.alloc(2_000_000, 'a ')), /too long|could not|too complex/);
    config.parseTimeoutMs = old;
  } finally { config.parseInWorker = false; }
});

test('mid-flight document delete prevents saving deleted passage in chat history', async () => {
  const db = openDb(':memory:'); const u = mkUser(db); const c = conv(db, u);
  const { documentId } = await upload(db, u, 'temp.txt', 'Secret project codename is NARWHAL42 for Q3 launch.');
  const base = mockLLM();
  const slowLLM = {
    condense: base.condense,
    async answer(sys: string, user: string) {
      deleteDocument(db, u, documentId);
      return base.answer(sys, user);
    },
  };
  const r = await ask(db, slowLLM, null, { userId: u, conversationId: c, question: 'What is the secret project codename?' });
  assert.equal(r.answer.abstained, true);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM message_docs').get() as any).c, 0);
  const rows = db.prepare('SELECT content, payload FROM messages WHERE conversation_id = ?').all(c) as Array<{ content: string; payload: string | null }>;
  assert.ok(rows.every((row) => !row.content.includes('NARWHAL42') && !(row.payload ?? '').includes('NARWHAL42')));
});

test('HTTP routes enforce origin/auth and support signup, upload, chat, delete', async () => {
  const { createApp } = await import('../src/app.ts');
  const db = openDb(':memory:');
  const server = createApp(db, mockLLM()).listen(0, '127.0.0.1');
  await new Promise<void>((res, rej) => { server.once('listening', () => res()); server.once('error', rej); });
  try {
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    const origin = config.appOrigin;
    // Bad origin rejected on state-changing routes
    const bad = await fetch(`${base}/api/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 403);
    // Signup trims email whitespace and sets cookie
    const s = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: '  alice@example.com ', password: 'correct-horse-battery' }),
    });
    assert.equal(s.status, 201);
    const cookie = s.headers.get('set-cookie')!.split(';')[0];
    // Duplicate signup returns 409
    const dup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: 'alice@example.com', password: 'correct-horse-battery' }),
    });
    assert.equal(dup.status, 409);
    // Upload a txt file
    const fd = new FormData();
    fd.append('file', new Blob(['The annual deductible is 750 dollars for employees.'], { type: 'text/plain' }), 'benefits.txt');
    const up = await fetch(`${base}/api/documents`, { method: 'POST', headers: { origin, cookie }, body: fd });
    assert.equal(up.status, 202);
    const { documentId } = await up.json() as any;
    for (let i = 0; i < 20; i++) {
      const docs = await (await fetch(`${base}/api/documents`, { headers: { cookie } })).json() as any;
      if (docs.documents[0].versions[0].status === 'ready') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    // Create conversation and ask
    const convRes = await fetch(`${base}/api/conversations`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: '{}' });
    const { id: cid } = await convRes.json() as any;
    const msgRes = await fetch(`${base}/api/conversations/${cid}/messages`, {
      method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'What is the annual deductible?' }),
    });
    assert.equal(msgRes.status, 200);
    const msg = await msgRes.json() as any;
    assert.equal(msg.answer.abstained, false);
    assert.match(msg.answer.claims[0].text, /750/);
    // Delete document and verify conversation turn is cleared
    const del = await fetch(`${base}/api/documents/${documentId}`, { method: 'DELETE', headers: { origin, cookie } });
    assert.equal(del.status, 200);
    const convAfter = await fetch(`${base}/api/conversations/${cid}`, { headers: { cookie } });
    assert.equal(convAfter.status, 404);
  } finally { server.close(); }
});

test('openaiCompatibleLLM handles tool calls and falls back to JSON content on 400', async () => {
  const { openaiCompatibleLLM } = await import('../src/llm.ts');
  let calls = 0;
  const mockFetch = (async (_url: string, init: any) => {
    calls++;
    const body = JSON.parse(init.body);
    if (calls === 1) {
      return new Response(JSON.stringify({
        choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify({ answerable: true, claims: [{ text: 'Fee is $10.', support: [{ source: 'S1', quote: 'Fee is $10.' }] }] }) } }] } }],
      }), { status: 200 });
    }
    if (calls === 2 && body.tool_choice) return new Response(JSON.stringify({ error: { code: 404, message: 'No endpoints support tool_choice' } }), { status: 200 });
    if (calls === 3) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: '<think>checking S1</think>\nHere is the result:\n```json\n{"answerable":true,"claims":[{"text":"Notice is 30 days.","support":[{"source":"S1","quote":"Notice is 30 days."}]}]}\n```' } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'What is the notice period?' } }] }), { status: 200 });
  }) as typeof fetch;
  const llm = openaiCompatibleLLM({ apiKey: 'test', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free', fetchFn: mockFetch });
  const a1 = await llm.answer('sys', 'user');
  assert.equal(a1.claims[0].text, 'Fee is $10.');
  const a2 = await llm.answer('sys', 'user');
  assert.equal(a2.claims[0].text, 'Notice is 30 days.');
  assert.equal(await llm.condense('user: hi', 'notice?'), 'What is the notice period?');
});
