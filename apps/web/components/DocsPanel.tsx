'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type Doc } from '@/lib/api';

type Props = { selected: string[]; setSelected: (ids: string[]) => void; onChanged: () => void };

export default function DocsPanel({ selected, setSelected, onChanged }: Props) {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [msg, setMsg] = useState('');
  const [conflict, setConflict] = useState<{ file: File; documentId: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const versionFor = useRef<string | null>(null);

  const load = useCallback(async () => {
    try { setDocs((await api<{ documents: Doc[] }>('/api/documents')).documents); }
    catch (e) { if (!(e instanceof ApiError && e.status === 401)) setMsg((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const busy = docs.some((d) => d.versions.some((v) => v.status === 'processing'));
  useEffect(() => { if (!busy) return; const t = setInterval(load, 2000); return () => clearInterval(t); }, [busy, load]);

  async function send(file: File, path: string) {
    const fd = new FormData(); fd.append('file', file);
    setMsg(`Uploading ${file.name}…`);
    try { await api(path, { method: 'POST', body: fd }); setMsg(''); await load(); onChanged(); }
    catch (e) {
      if (e instanceof ApiError && e.body?.code === 'NAME_EXISTS') { setConflict({ file, documentId: e.body.documentId }); setMsg(''); }
      else setMsg((e as Error).message);
    }
  }
  const onPick = (f: File | undefined) => {
    if (!f) return;
    const target = versionFor.current; versionFor.current = null;
    void send(f, target ? `/api/documents/${target}/versions` : '/api/documents');
  };
  async function remove(d: Doc) {
    if (!confirm(`Permanently delete "${d.name}"? Its text and any chat answers that cite it will be erased. This cannot be undone.`)) return;
    try { await api(`/api/documents/${d.id}`, { method: 'DELETE' }); setSelected(selected.filter((s) => s !== d.id)); await load(); onChanged(); }
    catch (e) { setMsg((e as Error).message); }
  }

  return (
    <aside className="w-80 shrink-0 border-r bg-white flex flex-col min-h-0">
      <div className="p-4 border-b space-y-2">
        <h2 className="font-semibold">Documents</h2>
        <button onClick={() => { versionFor.current = null; fileRef.current?.click(); }} className="w-full border border-dashed rounded-md py-3 text-sm text-slate-600 hover:bg-slate-50"
          onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); versionFor.current = null; onPick(e.dataTransfer.files[0]); }}>
          Drop a file or click to upload<br /><span className="text-xs text-slate-400">PDF, DOCX, TXT, MD</span>
        </button>
        <input ref={fileRef} type="file" hidden accept=".pdf,.docx,.txt,.md" onChange={(e) => { onPick(e.target.files?.[0]); e.target.value = ''; }} />
        {msg && <p className="text-xs text-slate-600" role="status">{msg}</p>}
        {conflict && (
          <div className="text-xs bg-amber-50 border border-amber-200 rounded p-2 space-y-1">
            <p>You already have a document named “{conflict.file.name}”. Is this a newer version of it?</p>
            <div className="flex gap-2">
              <button className="underline" onClick={() => { void send(conflict.file, `/api/documents/${conflict.documentId}/versions`); setConflict(null); }}>Yes, replace it</button>
              <button className="underline" onClick={() => { void send(conflict.file, '/api/documents?separate=1'); setConflict(null); }}>No, keep both</button>
              <button className="underline" onClick={() => setConflict(null)}>Cancel</button>
            </div>
          </div>
        )}
      </div>
      <ul className="flex-1 overflow-y-auto divide-y">
        {docs.length === 0 && <li className="p-4 text-sm text-slate-500">No documents yet.</li>}
        {docs.map((d) => {
          const cur = d.versions.find((v) => v.is_current); const latest = d.versions[0];
          return (
            <li key={d.id} className="p-3 text-sm space-y-1">
              <div className="flex items-start gap-2">
                <input type="checkbox" className="mt-1" title="Ask only about the checked documents" checked={selected.includes(d.id)} disabled={!cur}
                  onChange={(e) => setSelected(e.target.checked ? [...selected, d.id] : selected.filter((s) => s !== d.id))} />
                <div className="min-w-0 flex-1">
                  <p className="font-medium truncate" title={d.name}>{d.name}</p>
                  <p className="text-xs text-slate-500">
                    {cur ? `Version ${cur.version_no} · ${cur.pages ?? '?'} ${cur.pages === 1 ? 'section' : 'pages'}` : 'Not searchable'}
                    {latest?.status === 'processing' && ' · processing…'}
                  </p>
                </div>
              </div>
              {latest?.status === 'failed' && <p className="text-xs text-red-600">Version {latest.version_no} failed: {latest.error}</p>}
              {(cur?.warnings ?? []).map((w, i) => <p key={i} className="text-xs text-amber-700">⚠ {w}</p>)}
              <div className="flex gap-3 text-xs">
                <button className="underline text-slate-600" onClick={() => { versionFor.current = d.id; fileRef.current?.click(); }}>Upload new version</button>
                <button className="underline text-red-600" onClick={() => remove(d)}>Delete</button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="p-3 text-xs text-slate-500 border-t">{selected.length ? `Asking about ${selected.length} selected document(s).` : 'Asking about all documents.'}</p>
    </aside>
  );
}
