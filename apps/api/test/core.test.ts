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
