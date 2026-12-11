export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export type Version = { id: string; version_no: number; filename: string; status: 'processing' | 'ready' | 'failed'; error: string | null; warnings: string[]; pages: number | null; chunk_count: number; is_current: boolean; created_at: number };
export type Doc = { id: string; name: string; createdAt: number; versions: Version[] };
export type Citation = { n: number; chunkId: string; documentId: string; documentName: string; versionNo: number; pageStart: number | null; pageEnd: number | null; heading: string | null; quote: string; passage: string; outdated: boolean };
export type Answer = { abstained: boolean; reason?: string; claims: Array<{ text: string; cites: number[] }>; citations: Citation[]; dropped: number };
export type Msg = { id: string; role: 'user' | 'assistant'; content: string; answer: Answer | null };

export class ApiError extends Error { constructor(public status: number, message: string, public body: any) { super(message); } }

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(`${API}${path}`, {
    ...rest, credentials: 'include',
    headers: json !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? `Request failed (${res.status})`, body);
  return body as T;
}
