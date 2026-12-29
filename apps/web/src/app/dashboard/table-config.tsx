import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';

const columnTypes = ['text', 'integer', 'bigint', 'numeric', 'boolean', 'timestamptz', 'jsonb', 'uuid'];
const identifier = '[a-z_][a-z0-9_]{0,62}';

interface ColumnDraft {
  key: number;
  name: string;
  type: string;
  nullable: boolean;
  unique: boolean;
  reference: string;
}

interface EditorStyles {
  card: string;
  input: string;
  muted: string;
}

const primaryButton = 'rounded-lg bg-emerald-500 px-3 py-2 text-xs font-bold text-zinc-950 disabled:opacity-50';

export function TableBuilder({ tables, serviceKey, styles, table, onSaved }: {
  tables: Array<{ name: string }>;
  serviceKey: string;
  styles: EditorStyles;
  table?: string;
  onSaved: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [access, setAccess] = useState('private');
  const [columns, setColumns] = useState<ColumnDraft[]>([
    { key: 0, name: '', type: 'text', nullable: true, unique: false, reference: '' },
  ]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const input = `rounded-lg border px-2.5 py-2 text-xs ${styles.input}`;
  const action = table ? 'Add columns' : 'Create table';

  function updateColumn(key: number, patch: Partial<ColumnDraft>) {
    setColumns((current) => current.map((column) => column.key === key ? { ...column, ...patch } : column));
  }

  if (!open) {
    return <button className={primaryButton} onClick={() => setOpen(true)}>{action}</button>;
  }

  return (
    <form className={`space-y-4 rounded-xl border p-4 ${styles.card}`} onSubmit={async (event) => {
      event.preventDefault();
      setSaving(true);
      setError('');
      try {
        await apiFetch(table ? `/v1/tables/${encodeURIComponent(table)}/columns` : '/v1/tables', {
          method: table ? 'PATCH' : 'POST', apiKey: serviceKey,
          body: JSON.stringify({ name, access, columns: columns.map(({ name, type, nullable, unique, reference }) => ({
            name, type, nullable, unique,
            references: reference ? { table: reference, column: 'id', onDelete: 'RESTRICT' } : undefined,
          })) }),
        });
      } catch (error) {
        setError(error instanceof Error ? error.message : 'Could not save the table.');
        return;
      } finally {
        setSaving(false);
      }
      setOpen(false);
      setName('');
      setAccess('private');
      setColumns([{ key: 0, name: '', type: 'text', nullable: true, unique: false, reference: '' }]);
      onSaved(table ?? name);
    }}>
      <fieldset disabled={saving} className="space-y-4">
        {!table && <div className="flex flex-wrap gap-3">
          <label className="grid gap-1 text-xs">Table name
            <input required autoFocus pattern={identifier} placeholder="e.g. projects" value={name}
              onChange={(event) => setName(event.target.value)} className={input} />
          </label>
          <label className="grid gap-1 text-xs">Initial access
            <select value={access} onChange={(event) => setAccess(event.target.value)} className={input}>
              <option value="private">Private · service key only</option>
              <option value="public">Public · allow reads and writes</option>
            </select>
          </label>
        </div>}
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Columns</h3>
          {!table && <p className={`text-xs ${styles.muted}`}>Stackwire adds a UUID primary key and timestamps when you omit id, created_at, and updated_at.</p>}
          {columns.map((column, index) => (
            <div key={column.key} className="flex flex-wrap items-center gap-2">
              <input required pattern={identifier} aria-label={`Column ${index + 1} name`} placeholder="Column name"
                className={input} value={column.name} onChange={(event) => updateColumn(column.key, { name: event.target.value })} />
              <select className={input} aria-label={`Column ${index + 1} type`} value={column.type}
                onChange={(event) => updateColumn(column.key, { type: event.target.value, reference: '' })}>
                {columnTypes.map((type) => <option key={type}>{type}</option>)}
              </select>
              <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={!column.nullable}
                onChange={(event) => updateColumn(column.key, { nullable: !event.target.checked })} /> Required</label>
              <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={column.unique}
                onChange={(event) => updateColumn(column.key, { unique: event.target.checked })} /> Unique</label>
              {column.type === 'uuid' && tables.length > 0 && (
                <select className={input} value={column.reference} aria-label={`Column ${index + 1} references`}
                  onChange={(event) => updateColumn(column.key, { reference: event.target.value })}>
                  <option value="">No foreign key</option>
                  {tables.map((table) => <option key={table.name} value={table.name}>{table.name}.id</option>)}
                </select>
              )}
              <button aria-label={`Remove column ${index + 1}`} disabled={columns.length === 1} type="button"
                className="p-2 text-rose-400 disabled:opacity-40"
                onClick={() => setColumns((current) => current.filter((item) => item.key !== column.key))}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          <button type="button" disabled={columns.length >= 100} className="flex items-center gap-1 text-xs font-semibold text-emerald-500"
            onClick={() => setColumns((current) => [...current, { key: current.at(-1)!.key + 1, name: '', type: 'text', nullable: true, unique: false, reference: '' }])}>
            <Plus className="h-4 w-4" /> Add column
          </button>
        </div>
        {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
        <div className="flex gap-3">
          <button className={primaryButton} disabled={saving}>{saving ? 'Saving…' : action}</button>
          <button type="button" className="text-xs" onClick={() => setOpen(false)}>Cancel</button>
        </div>
      </fieldset>
    </form>
  );
}

const rules = {
  service_only: 'Service key only', owner: 'Row owner', authenticated: 'Signed-in users', public: 'Public',
};
const operations = { selectRule: 'Read', insertRule: 'Insert', updateRule: 'Update', deleteRule: 'Delete' } as const;
type Operation = keyof typeof operations;
type Policy = Record<Operation, keyof typeof rules> & { ownerColumn: string };

export function TableAccess({ table, serviceKey, styles }: { table: string; serviceKey: string; styles: EditorStyles }) {
  const [policy, setPolicy] = useState<Policy>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const path = `/v1/policies/${encodeURIComponent(table)}`;
  const input = `rounded-lg border px-2.5 py-1.5 text-xs ${styles.input}`;

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ policy: Policy }>(path, { apiKey: serviceKey, signal: controller.signal })
      .then(({ policy }) => setPolicy(policy))
      .catch((error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [path, serviceKey]);

  return (
    <form className={`space-y-3 rounded-lg border p-3 ${styles.card}`} onSubmit={async (event) => {
      event.preventDefault();
      setSaving(true);
      setError('');
      setSaved(false);
      try {
        await apiFetch(path, { method: 'PUT', apiKey: serviceKey, body: JSON.stringify(policy) });
        setSaved(true);
      } catch (error) {
        setError(error instanceof Error ? error.message : 'Could not save access rules.');
      } finally { setSaving(false); }
    }}>
      <h4 className="text-sm font-semibold">Data API access</h4>
      {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
      {!policy && !error && <p className="text-xs">Loading access rules…</p>}
      {policy && <fieldset disabled={saving} className="space-y-3" onChange={() => setSaved(false)}>
        <div className="flex flex-wrap gap-3">
          {(Object.keys(operations) as Operation[]).map((operation) => (
            <label key={operation} className="grid gap-1 text-xs">{operations[operation]}
              <select className={input} value={policy[operation]}
                onChange={(event) => setPolicy({ ...policy, [operation]: event.target.value })}>
                {Object.entries(rules).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          ))}
          {Object.keys(operations).some((operation) => policy[operation as Operation] === 'owner') && (
            <label className="grid gap-1 text-xs">Owner column
              <input required pattern={identifier} className={input} value={policy.ownerColumn}
                onChange={(event) => setPolicy({ ...policy, ownerColumn: event.target.value })} />
            </label>
          )}
        </div>
        <button className={primaryButton} disabled={saving}>{saving ? 'Saving…' : 'Save access rules'}</button>
        {saved && <span role="status" className="ml-3 text-xs text-emerald-500">Saved</span>}
      </fieldset>}
    </form>
  );
}
