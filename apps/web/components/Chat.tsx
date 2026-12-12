'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Answer, type Citation, type Msg } from '@/lib/api';

const REASONS: Record<string, string> = {
  no_match: "I couldn't find anything relevant to that in your documents.",
  not_in_documents: "Your documents don't appear to contain an answer to that, so I won't guess.",
  unverified: "I found related passages but couldn't verify an answer against them, so I'm not answering. Try rephrasing or select a specific document.",
};

function Passage({ c }: { c: Citation }) {
  const i = c.passage.toLowerCase().indexOf(c.quote.toLowerCase());
  return (
    <pre className="whitespace-pre-wrap break-words text-xs bg-slate-50 border rounded p-2 font-sans">
      {i >= 0 ? (<>{c.passage.slice(0, i)}<mark className="bg-yellow-200">{c.passage.slice(i, i + c.quote.length)}</mark>{c.passage.slice(i + c.quote.length)}</>) : c.passage}
    </pre>
  );
}

function AnswerView({ a, onOpen }: { a: Answer; onOpen: (c: Citation) => void }) {
  if (a.abstained) return <p className="text-slate-700">{REASONS[a.reason ?? 'no_match']}</p>;
  const byN = new Map(a.citations.map((c) => [c.n, c]));
  return (
    <div className="space-y-2">
      <p>{a.claims.map((c, i) => (
        <span key={i}>{c.text}{' '}{c.cites.map((n) => (
          <button key={n} onClick={() => onOpen(byN.get(n)!)} className="align-super text-[10px] px-1 mx-0.5 rounded bg-slate-200 hover:bg-slate-300" aria-label={`Open source ${n}`}>{n}</button>
        ))}{' '}</span>
      ))}</p>
      <ul className="text-xs text-slate-500 space-y-0.5">
        {a.citations.map((c) => (
          <li key={c.n}>[{c.n}] <button className="underline" onClick={() => onOpen(c)}>{c.documentName}</button> · v{c.versionNo}
            {c.pageStart ? ` · p.${c.pageStart}${c.pageEnd && c.pageEnd !== c.pageStart ? `–${c.pageEnd}` : ''}` : ''}
            {c.outdated && <span className="ml-1 text-amber-700">(from an older version)</span>}</li>
        ))}
      </ul>
      {a.dropped > 0 && <p className="text-xs text-slate-400">{a.dropped} unsupported statement(s) were removed.</p>}
    </div>
  );
}

export default function Chat({ selectedDocs, refreshKey, onSignOut }: { selectedDocs: string[]; refreshKey: number; onSignOut: () => void }) {
  const [convs, setConvs] = useState<Array<{ id: string; title: string }>>([]);
  const [cid, setCid] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [q, setQ] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const [open, setOpen] = useState<Citation | null>(null);
  const end = useRef<HTMLDivElement>(null);

  const loadConvs = useCallback(async () => setConvs((await api<{ conversations: Array<{ id: string; title: string }> }>('/api/conversations')).conversations), []);
  const loadConv = useCallback(async (id: string) => { setMsgs((await api<{ messages: Msg[] }>(`/api/conversations/${id}`)).messages); }, []);
  useEffect(() => { void loadConvs().catch(() => {}); }, [loadConvs, refreshKey]);
  useEffect(() => { if (cid) void loadConv(cid).catch(() => { setCid(null); setMsgs([]); }); }, [cid, loadConv, refreshKey]);
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }); }, [msgs, busy]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const question = q.trim(); if (!question || busy) return;
    setBusy(true); setErr(''); setQ('');
    try {
      const isNew = !cid;
      const id = cid ?? (await api<{ id: string }>('/api/conversations', { method: 'POST', json: {} })).id;
      setMsgs((m) => [...m, { id: 'tmp', role: 'user', content: question, answer: null }]);
      const a = await api<Msg>(`/api/conversations/${id}/messages`, { method: 'POST', json: { question, docIds: selectedDocs.length ? selectedDocs : undefined } });
      setMsgs((m) => [...m, a]);
      if (isNew) setCid(id);
      void loadConvs().catch(() => {});
    } catch (x) { setErr((x as Error).message); setMsgs((m) => m.filter((x) => x.id !== 'tmp')); setQ(question); }
    finally { setBusy(false); }
  }

  return (
    <div className="flex-1 flex min-w-0 min-h-0">
      <section className="flex-1 flex flex-col min-w-0 min-h-0">
        <header className="flex items-center gap-2 p-3 border-b bg-white">
          <select className="border rounded px-2 py-1 text-sm max-w-xs" value={cid ?? ''} onChange={(e) => { setCid(e.target.value || null); if (!e.target.value) setMsgs([]); setOpen(null); }}>
            <option value="">New chat</option>
            {convs.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
          {cid && <button className="text-xs underline text-slate-500" onClick={async () => { await api(`/api/conversations/${cid}`, { method: 'DELETE' }); setCid(null); setMsgs([]); void loadConvs(); }}>Delete chat</button>}
          <button className="ml-auto text-sm underline text-slate-600" onClick={onSignOut}>Sign out</button>
        </header>
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {msgs.length === 0 && <p className="text-sm text-slate-500 max-w-md">Ask a question about your documents. Every answer lists the passages it came from. If the documents don’t contain the answer, I’ll say so instead of guessing.</p>}
          {msgs.map((m, i) => (
            <div key={m.id + i} className={m.role === 'user' ? 'flex justify-end' : ''}>
              <div className={`max-w-2xl rounded-lg px-3 py-2 text-sm ${m.role === 'user' ? 'bg-slate-900 text-white' : 'bg-white border'}`}>
                {m.role === 'user' ? m.content : m.answer ? <AnswerView a={m.answer} onOpen={setOpen} /> : m.content}
              </div>
            </div>
          ))}
          {busy && <p className="text-sm text-slate-500" role="status">Searching your documents and checking sources…</p>}
          <div ref={end} />
        </div>
        <form onSubmit={submit} className="p-3 border-t bg-white flex gap-2">
          <input className="flex-1 border rounded-md px-3 py-2 text-sm" placeholder="Ask about your documents…" value={q} onChange={(e) => setQ(e.target.value)} maxLength={2000} />
          <button disabled={busy || !q.trim()} className="bg-slate-900 text-white rounded-md px-4 text-sm disabled:opacity-50">Ask</button>
        </form>
        {err && <p role="alert" className="px-3 pb-2 text-sm text-red-600">{err}</p>}
      </section>
      {open && (
        <aside className="w-96 shrink-0 border-l bg-white p-4 overflow-y-auto space-y-2">
          <div className="flex justify-between"><h3 className="font-semibold text-sm">Source [{open.n}]</h3><button onClick={() => setOpen(null)} className="text-xs underline">Close</button></div>
          <p className="text-sm">{open.documentName} · version {open.versionNo}{open.pageStart ? ` · page ${open.pageStart}${open.pageEnd && open.pageEnd !== open.pageStart ? `–${open.pageEnd}` : ''}` : ''}</p>
          {open.heading && <p className="text-xs text-slate-500">Section: {open.heading}</p>}
          {open.outdated && <p className="text-xs text-amber-700">This answer was based on an older version of this document.</p>}
          <Passage c={open} />
        </aside>
      )}
    </div>
  );
}
