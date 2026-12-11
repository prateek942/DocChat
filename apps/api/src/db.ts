import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, name_key TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS documents_user ON documents(user_id);
CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, version_no INTEGER NOT NULL, filename TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing','ready','failed')),
  error TEXT, warnings TEXT NOT NULL DEFAULT '[]', pages INTEGER, chunk_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL, is_current INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS versions_doc ON versions(document_id);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE, ord INTEGER NOT NULL,
  page_start INTEGER, page_end INTEGER, kind TEXT NOT NULL, heading TEXT, text TEXT NOT NULL,
  embedding BLOB, emb_model TEXT);
CREATE INDEX IF NOT EXISTS chunks_user ON chunks(user_id);
CREATE INDEX IF NOT EXISTS chunks_version ON chunks(version_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text, chunk_id UNINDEXED, user_id UNINDEXED, document_id UNINDEXED, tokenize='porter unicode61');
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, turn_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
  payload TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id);
CREATE TABLE IF NOT EXISTS message_docs (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, document_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS message_docs_doc ON message_docs(document_id);
`;

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // secure_delete overwrites freed pages (table AND fts index) so deleted text is not left in the file.
  db.exec('PRAGMA secure_delete = ON; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Wipe freed content from the WAL file as well.
export function checkpoint(db: DB) { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }

/** Hard-delete a document and everything derived from it, including chat answers that cited it. */
export function deleteDocument(db: DB, userId: string, documentId: string): boolean {
  const doc = db.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').get(documentId, userId);
  if (!doc) return false;
  tx(db, () => {
    // whole turns (question + answer) whose answer cited this document
    const turns = db.prepare(
      `SELECT DISTINCT m.turn_id, m.conversation_id FROM messages m JOIN message_docs md ON md.message_id = m.id
       WHERE md.document_id = ? AND m.user_id = ?`).all(documentId, userId) as Array<{ turn_id: string; conversation_id: string }>;
    for (const t of turns) db.prepare('DELETE FROM messages WHERE turn_id = ? AND user_id = ?').run(t.turn_id, userId);
    for (const c of new Set(turns.map((t) => t.conversation_id)))
      db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?)').run(c, userId, c);
    db.prepare('DELETE FROM message_docs WHERE document_id = ?').run(documentId);
    db.prepare('DELETE FROM chunks_fts WHERE document_id = ? AND user_id = ?').run(documentId, userId);
    db.prepare('DELETE FROM documents WHERE id = ? AND user_id = ?').run(documentId, userId); // cascades versions + chunks
  });
  checkpoint(db);
  return true;
}

export function deleteUserData(db: DB, userId: string) {
  tx(db, () => {
    db.prepare('DELETE FROM chunks_fts WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM messages WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId); // cascades the rest
  });
  checkpoint(db);
}
