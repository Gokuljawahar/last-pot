import { useCallback, useEffect, useMemo, useState } from 'react';

import { ChainBackend, EXPLORER, type Deployment } from './chain.ts';
import deployments from './deployments.json';
import { Decision, Phase, canReturnRemainder, money, parseMoney, pct, rate, same, short, type Addr, type Backend, type Pot } from './model.ts';
import { CreatePot } from './CreatePot.tsx';
import { PracticeBackend } from './practice.ts';
import { buildStory, type Step } from './story.ts';

const testnet = (deployments as unknown as Record<string, Deployment | undefined>)['97'];
const REPO = 'https://github.com/Gokuljawahar/last-pot';
const params = new URLSearchParams(location.search);

function reason(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; metaMessages?: string[] };
  const named = err.metaMessages?.find((m) => /Error: \w+/.test(m));
  return (named ? `The contract refused: ${named.replace('Error: ', '').trim()}` : err.shortMessage) ?? err.message ?? 'Something went wrong.';
}

function when(seconds: number): string {
  if (seconds <= 0) return 'now';
  const [d, h, m] = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.ceil((seconds % 3600) / 60)];
  return d ? `in ${d} d ${h} h` : h ? `in ${h} h ${m} min` : `in ${m} min`;
}

export function App() {
  const [backend, setBackend] = useState<Backend>(() => new PracticeBackend());
  const [viewer, setViewer] = useState<Addr | null>(null);
  const [potId, setPotId] = useState(Number(params.get('pot') ?? 1));
  const [pot, setPot] = useState<Pot | null>(null);
  const [revealed, setRevealed] = useState<Addr | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean; link?: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [story, setStory] = useState<Step[] | null>(null);

  const canSee = !backend.needsReveal || (!!viewer && same(revealed, viewer));
  const labels = useMemo(() => new Map(backend.people.map((p) => [p.address.toLowerCase(), p.label])), [backend]);
  const nameOf = (a: string) => labels.get(a.toLowerCase()) ?? short(a);

  const refresh = useCallback(async () => {
    try {
      setPot(await backend.load(potId, viewer, canSee));
    } catch (e) {
      setPot(null);
      // A fresh deployment has no pots, so offer to open the first one.
      if (potId === 1 && reason(e) === 'That pot does not exist.') setCreating(true);
      else setNote({ text: reason(e), bad: true });
    }
  }, [backend, potId, viewer, canSee]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { if (params.get('mode') === 'local') void connect('local'); }, []);

  const look = (who: Addr | null) => { setViewer(who); setNote(null); };

  async function run(label: string, job: () => Promise<string | void>) {
    setBusy(label);
    setNote(null);
    const previousTx = backend.lastTxUrl;
    try {
      const text = await job();
      if (text) setNote({ text, link: backend.lastTxUrl !== previousTx ? backend.lastTxUrl : undefined });
      await refresh();
    } catch (e) {
      setNote({ text: reason(e), bad: true });
    } finally {
      setBusy(null);
    }
  }

  async function connect(kind: 'local' | 'testnet') {
    await run('Connecting', async () => {
      const next = kind === 'local' ? await ChainBackend.local() : await ChainBackend.testnet(testnet!);
      setRevealed(null);
      setStory(null);
      setBackend(next);
      setViewer(kind === 'testnet' ? next.people[0].address : null);
    });
  }

  function startAgain() {
    setBackend(new PracticeBackend());
    setPotId(1);
    setCreating(false);
    look(null);
  }

  const act = (label: string, a: Parameters<Backend['act']>[2], done: string, from = viewer ?? backend.people[0].address) =>
    run(label, async () => { await backend.act(from, potId, a); return done; });

  return (
    <div className="page">
      <header>
        <a className="brand" href="./">Last Pot</a>
        <span className={`mode ${backend.mode}`}>
          {{ practice: 'Practice mode: simulated', local: 'Local test chain', testnet: 'BNB testnet: test money only' }[backend.mode]}
        </span>
        {backend.mode === 'practice' && testnet && <button className="quiet" onClick={() => void connect('testnet')}>Use BNB testnet</button>}
      </header>

      {backend.mode === 'practice' && <p className="simulated"><strong>This is a simulation.</strong> The people and amounts are made up. It runs in this tab with no wallet and no blockchain, and nothing is encrypted.</p>}

      {!story && <section className="lead">
        <h1>The money ran out. Everyone gets the same share.</h1>
        <p>When a company shuts down owing more than it has, Last Pot pays every creditor the same percentage. Nobody is paid first, and nobody’s salary or invoice is published.</p>
        {backend.mode === 'practice' && (
          <div className="start">
            <button className="watch" disabled={!!busy} onClick={() => { setNote(null); void buildStory().then(setStory); }}>Watch the story</button>
            <a href={REPO} target="_blank" rel="noreferrer">Code on GitHub</a>
            {testnet && <a href={`${EXPLORER}/address/${testnet.lastPot}`} target="_blank" rel="noreferrer">Deployed contract on BscScan</a>}
          </div>
        )}
      </section>}

      {!story && <nav className="viewer" aria-label="Choose whose view to see">
        <span>View as</span>
        <button aria-pressed={!viewer} onClick={() => look(null)}>The public</button>
        {backend.people.map((p) => <button key={p.address} aria-pressed={same(viewer, p.address)} onClick={() => look(p.address)}>{p.label}</button>)}
      </nav>}

      <div className="status" role="status" aria-live="polite">
        {busy ? <p className="note">{busy}…</p> : note && <p className={note.bad ? 'note bad' : 'note'}>{note.text}{note.link && <> <a href={note.link} target="_blank" rel="noreferrer">See what the public sees on BscScan</a></>}</p>}
      </div>

      {story ? <Story steps={story} nameOf={nameOf} onExit={() => setStory(null)} /> : creating ? (
        <CreatePot backend={backend} from={viewer ?? backend.people[0].address} busy={!!busy} onCancel={() => setCreating(false)}
          onCreate={(n) => run('Creating the pot', async () => {
            const id = await backend.create(viewer ?? backend.people[0].address, n);
            setPotId(id);
            setCreating(false);
            return `Pot ${id} is open. Creditors can now confirm what they are owed.`;
          })} />
      ) : pot && (
        <main>
          <Ledger pot={pot} viewer={viewer} nameOf={nameOf} />
          <Actions key={`${viewer}-${pot.id}`} look={look} pot={pot} viewer={viewer} nameOf={nameOf} busy={!!busy} act={act} run={run} backend={backend}
            reveal={backend.needsReveal && viewer && !canSee ? () => setRevealed(viewer) : undefined} />
        </main>
      )}

      <footer>
        {!story && !creating && <button className="quiet" onClick={() => setCreating(true)}>Open a new pot</button>}
        {!story && backend.mode === 'practice' && <button className="quiet" disabled={!!busy} onClick={startAgain}>Start again</button>}
        {!story && !creating && potId > 1 && <button className="quiet" onClick={() => setPotId(potId - 1)}>See pot {potId - 1}</button>}
        {backend.contractUrl && <a href={backend.contractUrl} target="_blank" rel="noreferrer">Contract on BscScan</a>}
        <p>Hackathon prototype. Unaudited, test money only, and not a substitute for insolvency law or legal advice.</p>
      </footer>
    </div>
  );
}

/** The Kiln Studio example, one step at a time. */
function Story({ steps, nameOf, onExit }: { steps: Step[]; nameOf: (a: string) => string; onExit: () => void }) {
  const [at, setAt] = useState(0);
  const [person, setPerson] = useState(0);
  const step = steps[at];
  useEffect(() => { window.scrollTo(0, 0); }, []);
  const view = step.views[Math.min(person, step.views.length - 1)];
  const last = at === steps.length - 1;
  const go = (n: number) => { setPerson(0); setAt(n); };
  return (
    <section className="story" aria-label="The Kiln Studio story">
      <div className="telling">
        <div aria-live="polite">
          <p className="count">Step {at + 1} of {steps.length}. {step.views.length > 1 ? 'Choose a view' : `Seen by: ${view.label}`}</p>
          <h2>{step.title}</h2>
          <p>{step.text}</p>
        </div>
        <div className="buttons">
          <button className="quiet" disabled={at === 0} onClick={() => go(at - 1)}>Back</button>
          {last ? <button onClick={onExit}>Try it yourself</button> : <button onClick={() => go(at + 1)}>Next</button>}
          {!last && <button className="quiet leave" onClick={onExit}>Leave the story</button>}
        </div>
        {step.views.length > 1 && (
          <>
            <div className="viewer" role="group" aria-label="Choose whose view to see">
              {step.views.map((v, i) => <button key={v.label} aria-pressed={i === person} onClick={() => setPerson(i)}>{v.label}</button>)}
            </div>
            <p aria-live="polite"><strong>{view.text}</strong></p>
          </>
        )}
      </div>
      <Ledger pot={view.pot} viewer={view.who} nameOf={nameOf} />
    </section>
  );
}

function Ledger({ pot, viewer, nameOf }: { pot: Pot; viewer: Addr | null; nameOf: (a: string) => string }) {
  const r = rate(pot);
  const open = pot.phase === Phase.Open;
  const stage = pot.now < pot.confirmBy ? `Creditors confirm. Closes ${when(pot.confirmBy - pot.now)}.`
    : pot.now < pot.objectBy ? `Creditors check the list. Closes ${when(pot.objectBy - pot.now)}.`
    : 'The windows are closed. Anyone can fix the rate now.';
  return (
    <section className="ledger">
      <div className="head">
        <div>
          <h2>{pot.name}</h2>
          <p>{open ? stage : pot.phase === Phase.Locked ? 'Closed. Waiting for the totals.' : pot.heldOpen ? `Rate fixed. ${pot.heldOpen} ${pot.heldOpen === 1 ? 'claim is' : 'claims are'} held for the arbiter.` : pot.shareRound ? 'Rate fixed for everyone. Leftover from held claims was then shared too, so accepted creditors got slightly more.' : 'Rate fixed for everyone.'}</p>
        </div>
        <dl>
          <div><dt>In the pot</dt><dd>{r !== null ? money(pot.totalPot) : pot.potVisible !== undefined ? money(pot.potVisible) : <Sealed />}</dd></div>
          <div><dt>Owed in total</dt><dd>{r !== null ? money(pot.totalClaims) : <Sealed />}</dd></div>
          <div className="rate"><dt>Everyone gets</dt><dd>{r !== null ? pct(r) : <Sealed />}</dd></div>
        </dl>
      </div>
      <ol className="rows">
        {pot.claims.map((c, i) => {
          const done = r !== null && i < pot.paidCount && (!c.held || (c.decision !== 0 && c.decision !== Decision.Reject));
          const state = c.decision === Decision.Reject ? 'Rejected' : done ? 'Paid'
            : c.held ? (c.decision ? 'Accepted' : 'Held, share reserved')
            : c.objections >= 2 ? 'Will be held' : c.confirmed ? 'Confirmed' : 'Not confirmed yet';
          return (
            <li key={c.creditor} className={same(viewer, c.creditor) ? 'me' : ''}>
              <div className="who"><strong>{nameOf(c.creditor)}</strong><span>{state}{c.objections > 0 && `, ${c.objections} ${c.objections === 1 ? 'objection' : 'objections'}`}</span></div>
              <div className="bar" aria-hidden="true">
                <i className={done ? 'fill' : c.held && !c.decision ? 'fill held' : 'fill none'} style={{ width: r !== null ? `${r / 100}%` : 0 }} />
                {r !== null && <b style={{ left: `${r / 100}%` }} />}
              </div>
              <div className="sum"><span>Owed</span>{c.company !== undefined ? money(c.company) : <Sealed />}{c.own !== undefined && c.own !== c.company && <em>says {money(c.own)}</em>}</div>
              <div className="sum"><span>Paid</span>{r === null ? '–' : c.paid !== undefined ? money(c.paid) : <Sealed />}</div>
            </li>
          );
        })}
      </ol>
      <p className="key">Bars are all the same length on purpose: the page cannot show who is owed more. Amounts are in cUSDC. Names on the list, match results, timing and both totals are public.</p>
    </section>
  );
}

const Sealed = () => <span className="sealed" title="Encrypted. You do not have permission to read this.">sealed</span>;

type ActionsProps = {
  pot: Pot; viewer: Addr | null; nameOf: (a: string) => string; busy: boolean; backend: Backend; reveal?: () => void; look: (who: Addr) => void;
  act: (label: string, a: Parameters<Backend['act']>[2], done: string, from?: Addr) => Promise<void>;
  run: (label: string, job: () => Promise<string | void>) => Promise<void>;
};

function Actions({ pot, viewer, nameOf, busy, backend, reveal, act, run, look }: ActionsProps) {
  const [amount, setAmount] = useState('');
  const [target, setTarget] = useState(0);
  const [why, setWhy] = useState('');
  const [asked, setAsked] = useState(false);
  const warning = asked ? backend.skipWarning?.(pot.id) : null;
  const skip = () => { setAsked(false); void run('Moving the clock', () => backend.skipTime!(pot.id)); };
  const isCompany = same(viewer, pot.company);
  const isArbiter = same(viewer, pot.arbiter);
  const me = pot.claims.findIndex((c) => same(c.creditor, viewer));
  const mine = pot.claims[me];
  const open = pot.phase === Phase.Open;
  const settled = pot.phase === Phase.Settled;
  const allPaid = pot.paidCount === pot.claims.length;
  const value = parseMoney(amount);
  const held = pot.claims.map((c, i) => ({ c, i })).filter(({ c }) => c.held && !c.decision);
  const rejected = pot.claims.some((c) => c.held);
  const short_ = pot.totalPot < pot.totalClaims;
  const others = pot.claims.map((c, i) => ({ c, i })).filter(({ i }) => i !== me);
  const pick = others.some((o) => o.i === target) ? target : (others[0]?.i ?? 0);

  return (
    <aside className="actions">
      {reveal && <div className="block"><h3>Your figures are sealed</h3><p>Sign once to read the amounts you have permission to see. It costs nothing.</p><button disabled={busy} onClick={reveal}>Show my figures</button></div>}

      {isCompany && open && (
        <form className="block" onSubmit={(e) => { e.preventDefault(); if (value) void act('Putting money in', { type: 'fund', amount: value }, 'The money is in the pot. It can only leave as equal shares.').then(() => setAmount('')); }}>
          <h3>Put in what is left</h3>
          <label>Amount in cUSDC<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="40,000" /></label>
          <button disabled={busy || !value}>Put money in</button>
          {backend.testMoney && <button type="button" className="quiet" disabled={busy} onClick={() => run('Getting test money', async () => { await backend.testMoney!(viewer!); return 'You have 100,000 test cUSDC.'; })}>Get test money</button>}
        </form>
      )}

      {isCompany && pot.potVisible !== undefined && pot.potVisible > 0n && !allPaid && (
        <div className="block">
          <h3>Pay a friend first?</h3>
          <label>Person<select value={target} onChange={(e) => setTarget(Number(e.target.value))}>{pot.claims.map((c, i) => <option key={c.creditor} value={i}>{nameOf(c.creditor)}</option>)}</select></label>
          <button className="quiet" disabled={busy} onClick={() => run('Trying', () => backend.tryPayFirst(viewer!, pot.id, target))}>Try to pay {nameOf(pot.claims[target].creditor).split(',')[0]} now</button>
        </div>
      )}

      {mine && open && !mine.confirmed && pot.now < pot.confirmBy && (
        <form className="block" onSubmit={(e) => { e.preventDefault(); if (value) void act('Confirming', { type: 'confirm', amount: value }, 'Your figure is in. You can only enter it once.').then(() => setAmount('')); }}>
          <h3>What are you owed?</h3>
          {mine.company !== undefined && <p>The company says {money(mine.company)}. If you enter a different figure, your share is held until the arbiter decides.</p>}
          <label>Amount in cUSDC<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <button disabled={busy || !value}>Confirm my claim</button>
        </form>
      )}

      {mine && open && pot.now < pot.objectBy && (
        <form className="block" onSubmit={(e) => { e.preventDefault(); void act('Objecting', { type: 'object', index: pick, reason: why }, 'Your objection is public. Two objections hold a claim for the arbiter.').then(() => setWhy('')); }}>
          <h3>Someone you don’t recognise?</h3>
          <label>Name<select value={pick} onChange={(e) => setTarget(Number(e.target.value))}>{others.map(({ c, i }) => <option key={c.creditor} value={i}>{nameOf(c.creditor)}</option>)}</select></label>
          <label>Reason, shown publicly<input value={why} maxLength={140} onChange={(e) => setWhy(e.target.value)} placeholder="Never worked here" /></label>
          <button className="quiet" disabled={busy || !why.trim()}>Object</button>
        </form>
      )}

      {isArbiter && settled && held.map(({ c, i }) => (
        <div className="block" key={c.creditor}>
          <h3>Decide: {nameOf(c.creditor)}</h3>
          <p>{c.company === undefined ? 'Show your figures to read both amounts.' : c.confirmed ? `Company says ${money(c.company)}. Creditor says ${money(c.own ?? 0n)}.` : `Company says ${money(c.company)}. The creditor never confirmed.`}</p>
          <button disabled={busy} onClick={() => act('Recording the decision', { type: 'resolve', index: i, decision: Decision.CompanyFigure }, 'Paid on the company’s figure, at the same rate as everyone.')}>Accept company figure</button>
          {c.confirmed && c.own !== c.company && <button disabled={busy} onClick={() => act('Recording the decision', { type: 'resolve', index: i, decision: Decision.CreditorFigure }, 'Paid on the creditor’s figure, at the same rate as everyone.')}>Accept creditor figure</button>}
          <button className="quiet" disabled={busy} onClick={() => act('Recording the decision', { type: 'resolve', index: i, decision: Decision.Reject }, 'Rejected. The reserved share can go to the other creditors.')}>Reject claim</button>
        </div>
      ))}

      <div className="block">
        <h3>Anyone can do this</h3>
        {pot.phase !== Phase.Settled && pot.now < pot.objectBy && <p>When both windows close, anyone can fix the rate. The company cannot delay it.</p>}
        {backend.skipTime && open && pot.now < pot.objectBy && !warning && <button className="quiet" disabled={busy} onClick={() => (backend.skipWarning?.(pot.id) ? setAsked(true) : skip())}>Skip to the next deadline</button>}
        {warning && open && pot.now < pot.objectBy && (
          <div className="warn" role="alert">
            <p><strong>Skip already?</strong> {warning.text}</p>
            {warning.fixer && !same(viewer, warning.fixer) && <button disabled={busy} onClick={() => look(warning.fixer!)}>{same(warning.fixer, pot.company) ? 'Put money in' : 'Confirm a claim'} as {nameOf(warning.fixer).split(',')[0]}</button>}
            <button className="quiet" disabled={busy} onClick={() => setAsked(false)}>Don’t skip</button>
            <button className="quiet" disabled={busy} onClick={skip}>Skip anyway</button>
          </div>
        )}
        {pot.phase !== Phase.Settled && pot.now >= pot.objectBy && <button disabled={busy} onClick={() => act('Fixing the rate', { type: 'close' }, 'The rate is fixed. It is the same for everyone.')}>Fix the rate</button>}
        {settled && !allPaid && <button disabled={busy} onClick={() => act('Paying', { type: 'pay' }, 'Everyone who was not held has been paid.')}>Pay everyone</button>}
        {settled && allPaid && held.length > 0 && <p>Waiting for the arbiter to decide {held.length === 1 ? 'one held claim' : `${held.length} held claims`}. Those shares are reserved.</p>}
        {settled && allPaid && !held.length && short_ && rejected && pot.shareRound < 3 && <button disabled={busy} onClick={() => act('Sharing', { type: 'share' }, 'Anything left from the held claims went to the accepted creditors.')}>Share what was left over</button>}
        {canReturnRemainder(pot) && <button className="quiet" disabled={busy} onClick={() => act('Returning the remainder', { type: 'remainder' }, 'Anything left after every creditor was paid went back to the company.')}>Return what is left to the company</button>}
        {settled && allPaid && !held.length && (!short_ || !rejected || pot.shareRound >= 3) && <p>Finished. Everyone accepted was paid on the same terms.</p>}
      </div>
    </aside>
  );
}
