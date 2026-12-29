'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { apiFetch, STACKWIRE_RELEASE } from '@/lib/api';

interface Listing {
  id: string;
  title: string;
  description: string | null;
  category: string;
  price: string | number | null;
}

const listingsPath = '/v1/rest/classified_listings';
const field = 'w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm';
const button = 'rounded-lg bg-emerald-800 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';

export default function ClassifiedsPage() {
  const { key: apiKey } = useParams<{ key: string }>();
  const [rows, setRows] = useState<Listing[]>([]);
  const [category, setCategory] = useState('');
  const [activeCategory, setActiveCategory] = useState('');
  const [revision, setRevision] = useState(0);
  const [accessToken, setAccessToken] = useState('');
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ order: 'created_at.desc', limit: '50' });
    if (activeCategory) query.set('category', `eq.${activeCategory}`);
    setLoading(true);
    setError('');
    apiFetch<{ data: Listing[] }>(`${listingsPath}?${query}`, { apiKey, signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setRows(data); })
      .catch((error) => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [apiKey, activeCategory, revision]);

  return (
    <main className="min-h-screen bg-stone-50 px-5 py-12 text-stone-900">
      <div className="mx-auto max-w-5xl space-y-8">
        <header className="border-b border-stone-300 pb-5">
          <h1 className="text-4xl font-semibold tracking-tight">Classifieds</h1>
        </header>
        <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_19rem]">
          <section aria-label="Listings" className="space-y-4">
            <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); setActiveCategory(category.trim()); }}>
              <label className="flex-1 space-y-1 text-sm">Category
                <input className={field} value={category} onChange={(event) => setCategory(event.target.value)} placeholder="All categories" />
              </label>
              <button className={button}>Search</button>
            </form>
            {error ? <p role="alert">{error}</p> : loading ? <p>Loading listings…</p> : rows.length === 0 ? <p>No listings found.</p> : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {rows.map((row) => <li key={row.id} className="rounded-xl border border-stone-200 bg-white p-4">
                  <p className="text-xs font-medium text-emerald-800">{row.category}</p>
                  <h2 className="mt-1 text-lg font-semibold">{row.title}</h2>
                  {row.price !== null && <p className="text-sm font-medium">Price {row.price}</p>}
                  {row.description && <p className="mt-2 whitespace-pre-wrap break-words text-sm text-stone-600">{row.description}</p>}
                </li>)}
              </ul>
            )}
          </section>
          <aside className="h-fit space-y-3 rounded-xl border border-stone-200 bg-white p-5">
            <h2 className="text-lg font-semibold">{accessToken ? 'Post a listing' : mode === 'signup' ? 'Create a seller account' : 'Sign in to post'}</h2>
            {actionError && <p role="alert" className="text-sm text-rose-700">{actionError}</p>}
            <form key={accessToken ? 'listing' : mode} className="space-y-3" onSubmit={async (event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const data = new FormData(form);
              setBusy(true);
              setActionError('');
              try {
                if (accessToken) {
                  const price = String(data.get('price') ?? '');
                  await apiFetch(listingsPath, { method: 'POST', apiKey, headers: { Authorization: `Bearer ${accessToken}` },
                    body: JSON.stringify({ title: data.get('title'), category: String(data.get('category')).trim(),
                      description: data.get('description'), price: price || null }) });
                  form.reset();
                  setCategory('');
                  setActiveCategory('');
                  setRevision((value) => value + 1);
                } else {
                  const session = await apiFetch<{ accessToken: string }>(`/v1/auth/${mode}`, { method: 'POST', apiKey,
                    body: JSON.stringify({ email: data.get('email'), password: data.get('password') }) });
                  setAccessToken(session.accessToken);
                }
              } catch (error) {
                setActionError(error instanceof Error ? error.message : 'Could not save.');
              } finally { setBusy(false); }
            }}>
              {accessToken ? <>
                <label className="block text-sm">Title<input name="title" required maxLength={140} className={field} /></label>
                <label className="block text-sm">Category<input name="category" required maxLength={60} className={field} /></label>
                <label className="block text-sm">Price<input name="price" type="number" min="0" step="0.01" className={field} /></label>
                <label className="block text-sm">Description<textarea name="description" maxLength={4000} className={field} /></label>
              </> : <>
                <label className="block text-sm">Email<input name="email" type="email" required className={field} /></label>
                <label className="block text-sm">Password<input name="password" type="password" required minLength={6} className={field} /></label>
              </>}
              <button disabled={busy || Boolean(error)} className={button}>{accessToken ? 'Publish listing' : mode === 'signup' ? 'Create account' : 'Sign in'}</button>
            </form>
            <button type="button" disabled={busy} className="text-sm font-medium text-emerald-800" onClick={() => {
              setActionError('');
              if (accessToken) setAccessToken('');
              else setMode(mode === 'login' ? 'signup' : 'login');
            }}>{accessToken ? 'Sign out' : mode === 'login' ? 'Create a seller account' : 'Use an existing account'}</button>
          </aside>
        </div>
        <footer className="border-t border-stone-300 pt-4 text-xs text-stone-600">© {new Date().getFullYear()} StackWire · {STACKWIRE_RELEASE}</footer>
      </div>
    </main>
  );
}
