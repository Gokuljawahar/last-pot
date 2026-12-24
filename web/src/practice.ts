// Practice mode: the same rules and arithmetic as contracts/LastPot.sol, run in this browser tab.
// Nothing here is encrypted or sent anywhere. It exists so that people can try the idea first.
import { Decision, Phase, UNIT, same, type Action, type Addr, type Backend, type NewPot, type Person, type Pot } from './model.ts';

type Entry = {
  creditor: Addr; confirmed: boolean; held: boolean; objections: Set<string>; decision: number;
  company: bigint; own: bigint; counted: bigint; paid: bigint;
};
type State = Omit<Pot, 'claims' | 'now'> & { pot: bigint; leftover: bigint; entries: Entry[] };

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Addr;

export const PEOPLE: Person[] = [
  { address: addr(0xc0), label: 'Founder' },
  { address: addr(0xa1), label: 'Ana, engineer' },
  { address: addr(0xa2), label: 'Bala, designer' },
  { address: addr(0xa3), label: 'Chitra, print shop' },
  { address: addr(0xa4), label: 'Divya, contractor' },
  { address: addr(0xe0), label: 'Arbiter' },
];

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export class PracticeBackend implements Backend {
  mode = 'practice' as const;
  people = PEOPLE;
  needsReveal = false;
  private pots: State[] = [];
  private offset = 0;

  private now = () => Math.floor(Date.now() / 1000) + this.offset;

  constructor() {
    const [company, ana, bala, chitra, divya, arbiter] = PEOPLE.map((p) => p.address);
    this.make(company, {
      name: 'Kiln Studio', arbiter, confirmMinutes: 60, objectMinutes: 60,
      creditors: [
        { address: ana, owed: 50_000n * UNIT },
        { address: bala, owed: 30_000n * UNIT },
        { address: chitra, owed: 15_000n * UNIT },
        { address: divya, owed: 5_000n * UNIT },
      ],
    });
  }

  private make(company: Addr, n: NewPot): number {
    const seen = new Set([company.toLowerCase(), n.arbiter.toLowerCase()]);
    need(seen.size === 2, 'The arbiter must be someone other than the company.');
    need(n.creditors.length >= 3 && n.creditors.length <= 20, 'List between 3 and 20 creditors.');
    for (const c of n.creditors) {
      need(!seen.has(c.address.toLowerCase()), 'Each creditor must be a different person, and not the company or arbiter.');
      seen.add(c.address.toLowerCase());
    }
    const id = this.pots.length + 1;
    const confirmBy = this.now() + n.confirmMinutes * 60;
    this.pots.push({
      id, name: n.name, company, arbiter: n.arbiter, confirmBy, objectBy: confirmBy + n.objectMinutes * 60,
      phase: Phase.Open, paidCount: 0, heldOpen: 0, shareRound: 0, remainderReturned: false, totalPot: 0n, totalClaims: 0n, pot: 0n, leftover: 0n,
      entries: n.creditors.map((c) => ({
        creditor: c.address, confirmed: false, held: false, objections: new Set(), decision: 0,
        company: c.owed, own: 0n, counted: c.owed, paid: 0n,
      })),
    });
    return id;
  }

  private get(id: number): State {
    const p = this.pots[id - 1];
    need(!!p, 'That pot does not exist.');
    return p;
  }

  async create(from: Addr, n: NewPot) {
    return this.make(from, n);
  }

  async load(id: number, viewer: Addr | null): Promise<Pot> {
    const { pot, leftover: _l, entries, ...rest } = this.get(id);
    const isCompany = same(viewer, rest.company);
    const isArbiter = same(viewer, rest.arbiter);
    return {
      ...rest, now: this.now(), potVisible: isCompany ? pot : undefined,
      claims: entries.map((e) => {
        const mine = same(viewer, e.creditor);
        const arb = isArbiter && e.held;
        return {
          creditor: e.creditor, confirmed: e.confirmed, held: e.held, objections: e.objections.size, decision: e.decision,
          company: isCompany || mine || arb ? e.company : undefined,
          own: e.confirmed && (mine || arb) ? e.own : undefined,
          paid: isCompany || mine ? e.paid : undefined,
        };
      }),
    };
  }

  private share = (p: State, amount: bigint) => (p.totalPot >= p.totalClaims ? amount : (amount * p.totalPot) / p.totalClaims);

  async act(from: Addr, id: number, a: Action) {
    const p = this.get(id);
    const now = this.now();
    if (a.type === 'fund') {
      need(p.phase === Phase.Open, 'The pot is closed.');
      p.pot += a.amount;
    } else if (a.type === 'confirm') {
      need(p.phase === Phase.Open && now < p.confirmBy, 'The time to confirm is over.');
      const e = p.entries.find((x) => same(x.creditor, from));
      need(!!e, 'You are not on the creditor list.');
      need(!e.confirmed, 'You already confirmed.');
      e.confirmed = true;
      e.own = min(a.amount, e.company * 2n);
      e.counted = max(e.own, e.company);
    } else if (a.type === 'object') {
      need(p.phase === Phase.Open && now < p.objectBy, 'The time to object is over.');
      const me = p.entries.findIndex((x) => same(x.creditor, from));
      need(me >= 0 && me !== a.index, 'Only other listed creditors can object.');
      need(!p.entries[a.index].objections.has(from), 'You already objected to this name.');
      p.entries[a.index].objections.add(from);
    } else if (a.type === 'close') {
      need(p.phase !== Phase.Settled && now >= p.objectBy, 'The windows are still open.');
      p.totalPot = p.pot;
      p.totalClaims = p.entries.reduce((s, e) => s + e.counted, 0n);
      for (const e of p.entries) e.held = !e.confirmed || e.own !== e.company || e.objections.size >= 2;
      p.heldOpen = p.entries.filter((e) => e.held).length;
      p.leftover = max(p.totalPot - p.totalClaims, 0n);
      p.phase = Phase.Settled;
    } else if (a.type === 'pay') {
      need(p.phase === Phase.Settled && p.paidCount < p.entries.length, 'Everyone in line has been paid.');
      for (; p.paidCount < p.entries.length; p.paidCount++) {
        const e = p.entries[p.paidCount];
        if (!e.held) e.paid += this.share(p, e.counted);
      }
    } else if (a.type === 'resolve') {
      const e = p.entries[a.index];
      need(p.phase === Phase.Settled && same(from, p.arbiter), 'Only the arbiter can decide.');
      need(e.held && e.decision === 0, 'This claim is not waiting for a decision.');
      need(a.decision !== Decision.CreditorFigure || e.confirmed, 'This creditor never gave a figure.');
      e.decision = a.decision;
      p.heldOpen--;
      const reserved = this.share(p, e.counted);
      if (a.decision !== Decision.Reject) {
        e.counted = a.decision === Decision.CompanyFigure ? e.company : e.own;
        e.paid += this.share(p, e.counted);
      }
      p.leftover += reserved - e.paid;
    } else if (a.type === 'share') {
      need(p.heldOpen === 0 && p.paidCount === p.entries.length, 'Some claims are still waiting.');
      need(p.totalPot < p.totalClaims && p.shareRound < 3, 'There is nothing left to share.');
      while (p.shareRound < 3) {
        const pool = p.leftover;
        for (const e of p.entries) {
          if (e.decision === Decision.Reject) continue;
          const bonus = min((pool * e.counted) / p.totalClaims, e.counted - e.paid);
          e.paid += bonus;
          p.leftover -= bonus;
        }
        p.shareRound++;
      }
    } else {
      need(p.heldOpen === 0 && p.paidCount === p.entries.length, 'Some claims are still waiting.');
      need(p.totalPot >= p.totalClaims || p.shareRound >= 3, 'Share the leftover first.');
      p.leftover = 0n;
      p.remainderReturned = true;
    }
  }

  async tryPayFirst() {
    return 'Refused. The pot has no function that pays one chosen person, so there was nothing to call.';
  }

  skipWarning(id: number) {
    const p = this.get(id);
    const empty = p.pot === 0n;
    const silent = p.entries.every((e) => !e.confirmed);
    const canConfirm = this.now() < p.confirmBy;
    if (!empty && !silent) return null;
    const text = [
      empty && 'The pot is empty, so everyone would get 0%.',
      silent && (canConfirm ? 'Nobody has confirmed what they are owed, so every claim would be held.' : 'Nobody confirmed in time, so every claim will be held for the arbiter.'),
    ].filter(Boolean).join(' ');
    return { text, fixer: empty ? p.company : canConfirm ? p.entries[0].creditor : undefined };
  }

  async skipTime(id: number) {
    const p = this.get(id);
    const next = this.now() < p.confirmBy ? p.confirmBy : p.objectBy;
    this.offset += Math.max(0, next - this.now() + 1);
  }
}
