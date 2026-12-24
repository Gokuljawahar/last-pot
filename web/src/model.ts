export const UNIT = 1_000_000n;
export const Phase = { None: 0, Open: 1, Locked: 2, Settled: 3 } as const;
export const Decision = { None: 0, CompanyFigure: 1, CreditorFigure: 2, Reject: 3 } as const;

export type Addr = `0x${string}`;
export type Person = { address: Addr; label: string };

export type Claim = {
  creditor: Addr;
  confirmed: boolean;
  held: boolean;
  objections: number;
  decision: number;
  /** Only the values the current viewer is allowed to read are filled in. */
  company?: bigint;
  own?: bigint;
  paid?: bigint;
};

export type Pot = {
  id: number;
  name: string;
  company: Addr;
  arbiter: Addr;
  confirmBy: number;
  objectBy: number;
  phase: number;
  paidCount: number;
  heldOpen: number;
  shareRound: number;
  remainderReturned: boolean;
  totalPot: bigint;
  totalClaims: bigint;
  /** Money in the pot before it is public. Only the company can read it. */
  potVisible?: bigint;
  now: number;
  claims: Claim[];
};

export type NewPot = {
  name: string;
  arbiter: Addr;
  confirmMinutes: number;
  objectMinutes: number;
  creditors: { address: Addr; owed: bigint }[];
};

export type Action =
  | { type: 'fund'; amount: bigint }
  | { type: 'confirm'; amount: bigint }
  | { type: 'object'; index: number; reason: string }
  | { type: 'close' }
  | { type: 'pay' }
  | { type: 'resolve'; index: number; decision: number }
  | { type: 'share' }
  | { type: 'remainder' };

export interface Backend {
  mode: 'practice' | 'local' | 'testnet';
  /** People you can switch between. On testnet this is only the connected wallet. */
  people: Person[];
  /** Practice shows figures straight away. On a chain, reading them takes a signature. */
  needsReveal: boolean;
  load(id: number, viewer: Addr | null, reveal: boolean): Promise<Pot>;
  create(from: Addr, pot: NewPot): Promise<number>;
  act(from: Addr, id: number, action: Action): Promise<void>;
  /** Tries to take money from the pot for one person. Resolves with the reason it was refused. */
  tryPayFirst(from: Addr, id: number, index: number): Promise<string>;
  skipTime?(id: number): Promise<void>;
  /** Practice only: why skipping now would spoil the example, and who can fix it. Null when all is well. */
  skipWarning?(id: number): { text: string; fixer?: Addr } | null;
  testMoney?(from: Addr): Promise<void>;
  /** Block explorer pages, on testnet only. */
  contractUrl?: string;
  lastTxUrl?: string;
}

/** True when money may be left that belongs to nobody on the list, so it can go back to the company. */
export function canReturnRemainder(p: Pot): boolean {
  if (p.phase !== Phase.Settled || p.heldOpen || p.paidCount < p.claims.length || p.remainderReturned) return false;
  const short = p.totalPot < p.totalClaims;
  const hadHeld = p.claims.some((c) => c.held);
  return short ? hadHeld && p.shareRound >= 3 : hadHeld || p.totalPot > p.totalClaims;
}

/** Basis points, so 4000 is 40%. Everyone is paid at this rate. */
export function rate(p: Pot): number | null {
  if (p.phase !== Phase.Settled) return null;
  if (p.totalPot >= p.totalClaims) return 10_000;
  return Number((p.totalPot * 10_000n) / p.totalClaims);
}

export const pct = (bp: number) => `${(bp / 100).toFixed(bp % 100 ? 2 : 0)}%`;

export function money(v: bigint): string {
  const whole = (v / UNIT).toLocaleString('en-US');
  const cents = (v % UNIT) / 10_000n;
  return cents ? `${whole}.${String(cents).padStart(2, '0')}` : whole;
}

export function parseMoney(s: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(s.replaceAll(',', '').trim());
  return m ? BigInt(m[1]) * UNIT + BigInt((m[2] ?? '').padEnd(6, '0')) : null;
}

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
