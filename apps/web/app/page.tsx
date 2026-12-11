'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import AuthForm from '@/components/AuthForm';
import DocsPanel from '@/components/DocsPanel';
import Chat from '@/components/Chat';

export default function Home() {
  const [user, setUser] = useState<string | null | undefined>(undefined); // undefined = checking
  const [selected, setSelected] = useState<string[]>([]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => { api<{ email: string }>('/api/auth/me').then((r) => setUser(r.email)).catch(() => setUser(null)); }, []);
  if (user === undefined) return <main className="min-h-screen grid place-items-center text-slate-500">Loading…</main>;
  if (user === null) return <AuthForm onDone={setUser} />;
  return (
    <div className="h-screen flex">
      <DocsPanel selected={selected} setSelected={setSelected} onChanged={() => setRefresh((n) => n + 1)} />
      <Chat selectedDocs={selected} refreshKey={refresh}
        onSignOut={async () => { await api('/api/auth/logout', { method: 'POST', json: {} }); setUser(null); setSelected([]); }} />
    </div>
  );
}
