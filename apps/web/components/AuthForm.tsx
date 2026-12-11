'use client';
import { useState } from 'react';
import { api } from '@/lib/api';

export default function AuthForm({ onDone }: { onDone: (email: string) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { const r = await api<{ email: string }>(`/api/auth/${mode}`, { method: 'POST', json: { email, password } }); onDone(r.email); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  return (
    <main className="min-h-screen grid place-items-center p-4">
      <form onSubmit={submit} className="w-full max-w-sm bg-white rounded-xl border border-slate-200 shadow-sm p-6 space-y-4">
        <h1 className="text-xl font-semibold">DocChat</h1>
        <p className="text-sm text-slate-500">Upload your documents and ask questions. Answers always show their source.</p>
        <input className="w-full border rounded-md px-3 py-2" type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        <input className="w-full border rounded-md px-3 py-2" type="password" placeholder="Password (10+ characters)" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
        {err && <p role="alert" className="text-sm text-red-600">{err}</p>}
        <button disabled={busy} className="w-full bg-slate-900 text-white rounded-md py-2 disabled:opacity-50">{mode === 'login' ? 'Sign in' : 'Create account'}</button>
        <button type="button" onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setErr(''); }} className="w-full text-sm text-slate-600 underline">
          {mode === 'login' ? 'New here? Create an account' : 'Have an account? Sign in'}
        </button>
      </form>
    </main>
  );
}
