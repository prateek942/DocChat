import { createHash, randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { config } from './config.ts';
import { deleteDocument, deleteUserData, type DB } from './db.ts';
import { checkLogin, createUser, endSession, requireAuth, startSession, validEmail, validPassword, type AuthedRequest } from './auth.ts';
import { sniff } from './ingest/parse.ts';
import { enqueueIngest, ingestVersion } from './ingest/pipeline.ts';
import { getEmbedder } from './embed.ts';
import { ask } from './chat.ts';
import type { LLM } from './llm.ts';

const uid = (req: Request) => (req as AuthedRequest).userId;
const cleanName = (n: string) => n.replace(/[\u0000-\u001f\u007f<>"\\/]/g, '_').slice(0, 200);

export function createApp(db: DB, llm: LLM) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // CORS for the Next.js origin + CSRF guard: state-changing requests must come from our own origin.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin === config.appOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') return void res.sendStatus(204);
    if (!['GET', 'HEAD'].includes(req.method) && origin !== config.appOrigin) return void res.status(403).json({ error: 'Bad origin.' });
    next();
  });

  const authLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
  const chatLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => uid(req) });
  const upLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => uid(req) });
  const auth = requireAuth(db);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxFileBytes, files: 1, fields: 5 } });

  // ---- auth
  app.post('/api/auth/signup', authLimiter, (req, res) => {
    const { email, password } = req.body ?? {};
    const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!validEmail(e)) return void res.status(400).json({ error: 'Enter a valid email.' });
    if (!validPassword(password)) return void res.status(400).json({ error: 'Password must be 10–72 characters.' });
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(e)) return void res.status(409).json({ error: 'That email is already registered.' });
    let id: string;
    try { id = createUser(db, e, password); }
    catch { return void res.status(409).json({ error: 'That email is already registered.' }); }
    startSession(db, res, id);
    res.status(201).json({ email: e });
  });
  app.post('/api/auth/login', authLimiter, (req, res) => {
    const { email, password } = req.body ?? {};
    const id = typeof email === 'string' && typeof password === 'string' ? checkLogin(db, email.trim().toLowerCase(), password) : null;
    if (!id) return void res.status(401).json({ error: 'Wrong email or password.' });
    startSession(db, res, id);
    res.json({ email: email.trim().toLowerCase() });
  });
  app.post('/api/auth/logout', (req, res) => { endSession(db, req, res); res.json({ ok: true }); });
  app.get('/api/auth/me', auth, (req, res) => {
    const u = db.prepare('SELECT email FROM users WHERE id = ?').get(uid(req)) as { email: string };
    res.json({ email: u.email });
  });
  app.delete('/api/auth/account', auth, (req, res) => { deleteUserData(db, uid(req)); res.clearCookie('sid', { path: '/' }); res.json({ ok: true }); });

  // ---- documents
  const listDocs = (userId: string) => {
    const docs = db.prepare('SELECT id, name, created_at FROM documents WHERE user_id = ? ORDER BY created_at DESC').all(userId) as any[];
    return docs.map((d) => {
      const versions = (db.prepare('SELECT id, version_no, filename, status, error, warnings, pages, chunk_count, is_current, created_at FROM versions WHERE document_id = ? AND user_id = ? ORDER BY version_no DESC').all(d.id, userId) as any[])
        .map((v) => ({ ...v, warnings: JSON.parse(v.warnings), is_current: !!v.is_current }));
      return { id: d.id, name: d.name, createdAt: d.created_at, versions };
    });
  };
  app.get('/api/documents', auth, (req, res) => res.json({ documents: listDocs(uid(req)) }));

  function startVersion(req: Request, res: Response, documentId: string, name: string) {
    const f = req.file!;
    const userId = uid(req);
    const kind = sniff(f.originalname, f.buffer);
    if (!kind) return void res.status(415).json({ error: 'Unsupported or mismatched file. Upload PDF, DOCX, TXT or MD.' });
    const hash = createHash('sha256').update(f.buffer).digest('hex');
    const cur = db.prepare('SELECT content_hash FROM versions WHERE document_id = ? AND is_current = 1').get(documentId) as { content_hash: string } | undefined;
    if (cur?.content_hash === hash) return void res.status(409).json({ code: 'IDENTICAL', error: 'This file is identical to the current version.' });
    const n = (db.prepare('SELECT COALESCE(MAX(version_no),0) m FROM versions WHERE document_id = ?').get(documentId) as { m: number }).m;
    const versionId = randomUUID();
    db.prepare(`INSERT INTO versions (id,document_id,user_id,version_no,filename,status,content_hash,created_at) VALUES (?,?,?,?,?,'processing',?,?)`)
      .run(versionId, documentId, userId, n + 1, cleanName(f.originalname), hash, Date.now());
    void enqueueIngest(() => ingestVersion(db, { userId, documentId, versionId, docName: name, kind, buf: f.buffer }));
    res.status(202).json({ documentId, versionId });
  }
  const single = (req: Request, res: Response, next: NextFunction) =>
    upload.single('file')(req, res, (err) => {
      if (err) return void res.status((err as any).code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: (err as any).code === 'LIMIT_FILE_SIZE' ? `File is larger than ${config.maxFileBytes / 1048576} MB.` : 'Upload failed.' });
      if (!req.file) return void res.status(400).json({ error: 'No file received.' });
      next();
    });

  app.post('/api/documents', auth, upLimiter, single, (req, res) => {
    const userId = uid(req);
    const name = cleanName(req.file!.originalname);
    const count = (db.prepare('SELECT COUNT(*) c FROM documents WHERE user_id = ?').get(userId) as { c: number }).c;
    if (count >= config.maxDocsPerUser) return void res.status(403).json({ error: 'Document limit reached.' });
    const existing = db.prepare('SELECT id FROM documents WHERE user_id = ? AND name_key = ?').get(userId, name.toLowerCase()) as { id: string } | undefined;
    if (existing && req.query.separate !== '1') return void res.status(409).json({ code: 'NAME_EXISTS', documentId: existing.id, error: `You already have "${name}".` });
    const documentId = randomUUID();
    db.prepare('INSERT INTO documents (id,user_id,name,name_key,created_at) VALUES (?,?,?,?,?)').run(documentId, userId, name, name.toLowerCase(), Date.now());
    startVersion(req, res, documentId, name);
    if (res.statusCode >= 400) db.prepare('DELETE FROM documents WHERE id = ?').run(documentId); // don't leave empty shells
  });
  app.post('/api/documents/:id/versions', auth, upLimiter, single, (req, res) => {
    const d = db.prepare('SELECT id, name FROM documents WHERE id = ? AND user_id = ?').get(req.params.id, uid(req)) as { id: string; name: string } | undefined;
    if (!d) return void res.status(404).json({ error: 'Not found.' });
    startVersion(req, res, d.id, d.name);
  });
  app.delete('/api/documents/:id', auth, (req, res) => {
    if (!deleteDocument(db, uid(req), String(req.params.id))) return void res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
  });

  // ---- conversations
  app.get('/api/conversations', auth, (req, res) =>
    res.json({ conversations: db.prepare('SELECT id, title, created_at AS createdAt FROM conversations WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(uid(req)) }));
  app.post('/api/conversations', auth, (req, res) => {
    const id = randomUUID();
    db.prepare('INSERT INTO conversations (id,user_id,title,created_at) VALUES (?,?,?,?)').run(id, uid(req), 'New chat', Date.now());
    res.status(201).json({ id });
  });
  app.get('/api/conversations/:id', auth, (req, res) => {
    const c = db.prepare('SELECT id, title FROM conversations WHERE id = ? AND user_id = ?').get(req.params.id, uid(req));
    if (!c) return void res.status(404).json({ error: 'Not found.' });
    const rows = db.prepare('SELECT id, turn_id, role, content, payload FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at, rowid').all(req.params.id, uid(req)) as any[];
    // flag citations that point at a version that has since been superseded
    const cur = new Map((db.prepare('SELECT document_id, version_no FROM versions WHERE user_id = ? AND is_current = 1').all(uid(req)) as any[]).map((v) => [v.document_id, v.version_no]));
    const messages = rows.map((m) => {
      const payload = m.payload ? JSON.parse(m.payload) : null;
      if (payload?.citations) for (const c of payload.citations) c.outdated = cur.get(c.documentId) !== c.versionNo;
      return { id: m.id, role: m.role, content: m.content, answer: payload };
    });
    res.json({ conversation: c, messages });
  });
  app.delete('/api/conversations/:id', auth, (req, res) => {
    db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?').run(req.params.id, uid(req));
    res.json({ ok: true });
  });
  app.post('/api/conversations/:id/messages', auth, chatLimiter, async (req, res) => {
    const userId = uid(req);
    const conv = db.prepare('SELECT id, title FROM conversations WHERE id = ? AND user_id = ?').get(req.params.id, userId) as { id: string; title: string } | undefined;
    if (!conv) return void res.status(404).json({ error: 'Not found.' });
    const q = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!q || q.length > 2000) return void res.status(400).json({ error: 'Ask a question (max 2000 characters).' });
    const ids: string[] | undefined = Array.isArray(req.body?.docIds) ? req.body.docIds.filter((x: unknown) => typeof x === 'string').slice(0, 50) : undefined;
    try {
      const out = await ask(db, llm, await getEmbedder(), { userId, conversationId: conv.id, question: q, docIds: ids });
      if (conv.title === 'New chat') db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND user_id = ?').run(q.slice(0, 60), conv.id, userId);
      res.json({ id: out.answerId, role: 'assistant', content: '', answer: { ...out.answer, citations: out.answer.citations.map((c) => ({ ...c, outdated: false })) } });
    } catch (e) {
      const m = (e as Error).message;
      console.error('[chat]', m);
      const hint = /\b401\b/.test(m) ? 'The AI API key was rejected.' : /\b429\b/.test(m) ? 'The AI provider is rate-limited right now. Please try again in a few seconds.' : 'Could not get an answer right now. Please try again.';
      res.status(502).json({ error: hint });
    }
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => { console.error('[unhandled]', err.message); res.status(500).json({ error: 'Something went wrong.' }); });
  return app;
}
