import { useState } from 'react';
import { isAddress } from 'viem';

import { parseMoney, same, type Addr, type Backend, type NewPot } from './model.ts';

type Row = { address: string; owed: string };

export function CreatePot({ backend, from, busy, onCreate, onCancel }: { backend: Backend; from: Addr; busy: boolean; onCreate: (n: NewPot) => void; onCancel: () => void }) {
  const known = backend.people.filter((p) => !same(p.address, from));
  const suggested = known.length > 3 ? known : [];
  const [name, setName] = useState('');
  const [arbiter, setArbiter] = useState<string>(suggested.at(-1)?.address ?? '');
  const [confirmMinutes, setConfirm] = useState('10');
  const [objectMinutes, setObject] = useState('10');
  const [rows, setRows] = useState<Row[]>(suggested.length ? suggested.slice(0, -1).map((p) => ({ address: p.address, owed: '' })) : [0, 1, 2].map(() => ({ address: '', owed: '' })));

  const set = (i: number, patch: Partial<Row>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const list = rows.map((r) => r.address.toLowerCase());
  const problem = !name.trim() ? 'Give the pot a name.'
    : !isAddress(arbiter) ? 'Enter the arbiter’s wallet address.'
    : same(arbiter, from) ? 'The arbiter must be someone other than the company.'
    : rows.length < 3 ? 'List at least 3 creditors. With fewer, people could work out each other’s amounts.'
    : rows.some((r) => !isAddress(r.address)) ? 'Every creditor needs a wallet address.'
    : new Set([...list, from.toLowerCase(), arbiter.toLowerCase()]).size !== rows.length + 2 ? 'Every creditor must be a different person, and not the company or arbiter.'
    : rows.some((r) => !parseMoney(r.owed)) ? 'Enter what each creditor is owed.'
    : !(Number(confirmMinutes) > 0 && Number(objectMinutes) > 0) ? 'Both windows need a length in minutes.'
    : null;

  const who = (value: string, onChange: (v: string) => void, label: string) => suggested.length ? (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>{known.map((p) => <option key={p.address} value={p.address}>{p.label}</option>)}</select>
  ) : <input aria-label={label} value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="0x…" spellCheck={false} />;

  return (
    <form className="create" onSubmit={(e) => {
      e.preventDefault();
      if (!problem) onCreate({ name: name.trim(), arbiter: arbiter as Addr, confirmMinutes: Number(confirmMinutes), objectMinutes: Number(objectMinutes), creditors: rows.map((r) => ({ address: r.address as Addr, owed: parseMoney(r.owed)! })) });
    }}>
      <h2>Open a new pot</h2>
      <label>Company name, shown publicly<input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
      <label>Arbiter, who decides disputes{who(arbiter, setArbiter, 'Arbiter')}</label>
      <div className="pair">
        <label>Minutes to confirm<input inputMode="numeric" value={confirmMinutes} onChange={(e) => setConfirm(e.target.value)} /></label>
        <label>Minutes to object<input inputMode="numeric" value={objectMinutes} onChange={(e) => setObject(e.target.value)} /></label>
      </div>
      <fieldset>
        <legend>Creditors. Names are public, amounts are sealed.</legend>
        {rows.map((r, i) => (
          <div className="row" key={i}>
            {who(r.address, (v) => set(i, { address: v }), `Creditor ${i + 1}`)}
            <input aria-label={`Owed to creditor ${i + 1}`} inputMode="decimal" placeholder="Owed" value={r.owed} onChange={(e) => set(i, { owed: e.target.value })} />
            <button type="button" className="quiet" aria-label={`Remove creditor ${i + 1}`} disabled={rows.length <= 3} onClick={() => setRows(rows.filter((_, k) => k !== i))}>Remove</button>
          </div>
        ))}
        {rows.length < 20 && !suggested.length && <button type="button" className="quiet" onClick={() => setRows([...rows, { address: '', owed: '' }])}>Add a creditor</button>}
      </fieldset>
      {rows.length < 5 && <p className="hint">With {rows.length} creditors, the others could pool their figures and work out the last person’s amount. A longer list protects people better.</p>}
      {problem && <p className="hint">{problem}</p>}
      <div className="buttons"><button disabled={busy || !!problem}>Open the pot</button><button type="button" className="quiet" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
