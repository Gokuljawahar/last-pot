// Talks to the real contract. "local" uses a Hardhat node with test accounts. "testnet" uses the
// visitor's wallet on BNB Smart Chain testnet and Zama's relayer.
import { createPublicClient, createWalletClient, custom, http, parseAbi, parseEventLogs, type Chain, type EIP1193Provider, type Hex, type WalletClient } from 'viem';
import { bscTestnet, hardhat, sepolia } from 'viem/chains';

import { lastPotAbi } from './abi.ts';
import { Phase, same, short, type Action, type Addr, type Backend, type NewPot, type Person, type Pot } from './model.ts';

declare global { interface Window { ethereum?: EIP1193Provider } }

const tokenAbi = parseAbi([
  'function isOperator(address holder, address spender) view returns (bool)',
  'function setOperator(address operator, uint48 until)',
  'function confidentialTransferFrom(address from, address to, bytes32 amount) returns (bytes32)',
  'function underlying() view returns (address)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
]);
const erc20Abi = parseAbi(['function mint(address to, uint256 amount)', 'function approve(address spender, uint256 amount) returns (bool)']);

export type Deployment = { chainId: number; lastPot: Addr; token: Addr; minWindow: number; fhevmChain?: unknown };

/** The part of the FHE client this app uses. */
type Fhe = {
  ready: Promise<unknown>;
  encryptValues(p: { values: { type: string; value: bigint }[]; contractAddress: string; userAddress: string }): Promise<{ encryptedValues: readonly string[]; inputProof: Hex }>;
  decryptPublicValuesWithSignatures(p: { encryptedValues: readonly Hex[] }): Promise<{ checkSignaturesArgs: { abiEncodedCleartexts: Hex; decryptionProof: Hex } }>;
  generateTransportKeyPair(): Promise<unknown>;
  signDecryptionPermit(p: Record<string, unknown>): Promise<unknown>;
  decryptValues(p: Record<string, unknown>): Promise<readonly { value: unknown }[]>;
};

/** Zama limits FHE work per transaction. Four creditors fit locally; three leaves headroom. */
const BATCH = 3;
export const EXPLORER = 'https://testnet.bscscan.com';
const ZERO = `0x${'0'.repeat(64)}`;
type RawClaim = { creditor: Addr; confirmed: boolean; held: boolean; objections: number; decision: number; companyFigure: Hex; creditorFigure: Hex; paid: Hex };

export class ChainBackend implements Backend {
  needsReveal = true;
  lastTxUrl?: string;
  private permits = new Map<string, { keys: unknown; permit: unknown }>();
  private clear = new Map<string, bigint>();
  private pub;

  private constructor(
    public mode: 'local' | 'testnet', public people: Person[], private d: Deployment, private chain: Chain,
    private transport: ReturnType<typeof http> | ReturnType<typeof custom>, private fhe: Fhe,
  ) {
    this.pub = createPublicClient({ chain, transport });
  }

  static async local(): Promise<ChainBackend> {
    const res = await fetch('/local.json');
    if (!res.ok || !res.headers.get('content-type')?.includes('json')) throw new Error('No local deployment found. Run npm run chain, then npm run deploy:local.');
    const d = (await res.json()) as Deployment;
    const transport = http('http://127.0.0.1:8545');
    const pub = createPublicClient({ chain: hardhat, transport });
    const accounts = (await pub.request({ method: 'eth_accounts' as never })) as Addr[];
    const names = ['Founder', 'Ana, engineer', 'Bala, designer', 'Chitra, print shop', 'Divya, contractor', 'Arbiter'];
    const [{ setFhevmRuntimeConfig, hasFhevmRuntimeConfig }, { createFhevmCleartextClient }] = await Promise.all([import('@fhevm/sdk/viem'), import('@fhevm/sdk/viem/cleartext')]);
    if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
    const fhe = createFhevmCleartextClient({ publicClient: pub as never, chain: d.fhevmChain as never }) as unknown as Fhe;
    await fhe.ready;
    return new ChainBackend('local', names.map((label, i) => ({ address: accounts[i], label })), d, hardhat, transport, fhe);
  }

  static async testnet(d: Deployment): Promise<ChainBackend> {
    const eth = window.ethereum;
    if (!eth) throw new Error('No wallet found. On a computer, install a browser wallet such as MetaMask. On a phone, open this page in your wallet app’s own browser. Practice mode needs no wallet.');
    const [address] = (await eth.request({ method: 'eth_requestAccounts' })) as Addr[];
    const wallet = createWalletClient({ chain: bscTestnet, transport: custom(eth) });
    try {
      await wallet.switchChain({ id: bscTestnet.id });
    } catch {
      await wallet.addChain({ chain: bscTestnet });
      await wallet.switchChain({ id: bscTestnet.id });
    }
    const transport = custom(eth);
    const pub = createPublicClient({ chain: bscTestnet, transport });
    const [{ createFhevmClient, setFhevmRuntimeConfig, hasFhevmRuntimeConfig }, chains] = await Promise.all([import('@fhevm/sdk/viem'), import('@fhevm/sdk/chains')]);
    // One thread works on any static host. Several threads need special response headers.
    if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({ singleThread: true });
    // Zama publishes its encryption key on Ethereum, so the SDK checks it there (Sepolia for testnets).
    const ethereum = createPublicClient({ chain: sepolia, transport: http('https://ethereum-sepolia-rpc.publicnode.com') });
    const fhe = createFhevmClient({ publicClient: pub as never, chain: chains.bscTestnet, options: { keyVerification: { chain: chains.sepolia, client: ethereum as never } } }) as unknown as Fhe;
    await fhe.ready;
    return new ChainBackend('testnet', [{ address, label: `My wallet ${short(address)}` }], d, bscTestnet, transport, fhe);
  }

  private wallet = (account: Addr): WalletClient => createWalletClient({ account, chain: this.chain, transport: this.transport });

  private async send(from: Addr, functionName: string, args: readonly unknown[], address = this.d.lastPot, abi: unknown = lastPotAbi) {
    // Simulating first turns a failure into a readable reason before the wallet asks to sign.
    const { request } = await this.pub.simulateContract({ account: from, address, abi, functionName, args } as never);
    const hash = await this.wallet(from).writeContract(request as never);
    const receipt = await this.pub.waitForTransactionReceipt({ hash });
    if (this.mode === 'testnet') this.lastTxUrl = `${EXPLORER}/tx/${hash}`;
    if (receipt.status !== 'success') throw new Error(`Transaction failed: ${hash}`);
    return receipt;
  }

  private async encrypt(user: Addr, values: bigint[]) {
    const r = await this.fhe.encryptValues({ values: values.map((value) => ({ type: 'euint64', value })), contractAddress: this.d.lastPot, userAddress: user });
    return { handles: r.encryptedValues as Hex[], proof: r.inputProof };
  }

  private async decrypt(viewer: Addr, handles: Hex[]) {
    const todo = [...new Set(handles)].filter((h) => h !== ZERO && !this.clear.has(viewer + h));
    if (!todo.length) return;
    let p = this.permits.get(viewer);
    if (!p) {
      const keys = await this.fhe.generateTransportKeyPair();
      const permit = await this.fhe.signDecryptionPermit({
        contractAddresses: [this.d.lastPot], startTimestamp: Math.floor(Date.now() / 1000) - 60, durationSeconds: 86_400,
        signerAddress: viewer, signer: this.wallet(viewer), transportKeyPair: keys,
      });
      p = { keys, permit };
      this.permits.set(viewer, p);
    }
    const out = await this.fhe.decryptValues({ encryptedValues: todo, contractAddress: this.d.lastPot, transportKeyPair: p.keys, signedPermit: p.permit });
    out.forEach((v, i) => this.clear.set(viewer + todo[i], BigInt(v.value as bigint)));
  }

  async load(id: number, viewer: Addr | null, reveal: boolean): Promise<Pot> {
    const read = (functionName: 'getPot' | 'getClaims') => this.pub.readContract({ address: this.d.lastPot, abi: lastPotAbi, functionName, args: [BigInt(id)] });
    const [p, raw, block] = await Promise.all([read('getPot') as Promise<any>, read('getClaims') as Promise<unknown>, this.pub.getBlock()]);
    const claims = raw as RawClaim[];
    if (p.phase === Phase.None) throw new Error('That pot does not exist.');
    const isCompany = same(viewer, p.company);
    const isArbiter = same(viewer, p.arbiter);
    const may = (c: RawClaim) => {
      const mine = same(viewer, c.creditor);
      return { company: isCompany || mine || (isArbiter && c.held), own: c.confirmed && (mine || (isArbiter && c.held)), paid: isCompany || mine };
    };
    if (reveal && viewer) {
      const handles = claims.flatMap((c) => { const m = may(c); return [m.company && c.companyFigure, m.own && c.creditorFigure, m.paid && c.paid]; });
      await this.decrypt(viewer, [isCompany && p.pot, ...handles].filter((h): h is Hex => !!h));
    }
    const get = (h: Hex) => (h === ZERO ? (reveal ? 0n : undefined) : this.clear.get((viewer ?? '') + h));
    return {
      id, name: p.name, company: p.company, arbiter: p.arbiter, confirmBy: Number(p.confirmBy), objectBy: Number(p.objectBy), phase: p.phase,
      paidCount: p.paidCount, heldOpen: p.heldOpen, shareRound: p.shareRound, remainderReturned: p.remainderReturned, totalPot: p.totalPot, totalClaims: p.totalClaims,
      potVisible: isCompany ? get(p.pot) : undefined, now: Math.max(Number(block.timestamp), this.mode === 'testnet' ? Math.floor(Date.now() / 1000) : 0),
      claims: claims.map((c) => {
        const m = may(c);
        return {
          creditor: c.creditor, confirmed: c.confirmed, held: c.held, objections: c.objections, decision: c.decision,
          company: m.company ? get(c.companyFigure) : undefined, own: m.own ? get(c.creditorFigure) : undefined, paid: m.paid ? get(c.paid) : undefined,
        };
      }),
    };
  }

  async create(from: Addr, n: NewPot) {
    const e = await this.encrypt(from, n.creditors.map((c) => c.owed));
    const now = Number((await this.pub.getBlock()).timestamp);
    // A minute of slack, because the transaction lands a little later than this estimate.
    const confirmBy = now + Math.max(n.confirmMinutes * 60, this.d.minWindow) + 60;
    const objectBy = confirmBy + Math.max(n.objectMinutes * 60, this.d.minWindow);
    const receipt = await this.send(from, 'createPot', [n.name, n.arbiter, BigInt(confirmBy), BigInt(objectBy), n.creditors.map((c) => c.address), e.handles, e.proof]);
    // From the receipt, because public BNB nodes refuse most log searches.
    return Number(parseEventLogs({ abi: lastPotAbi, logs: receipt.logs, eventName: 'PotCreated' })[0].args.potId);
  }

  async act(from: Addr, id: number, a: Action) {
    const pot = BigInt(id);
    const state = () => this.pub.readContract({ address: this.d.lastPot, abi: lastPotAbi, functionName: 'getPot', args: [pot] }) as Promise<any>;
    if (a.type === 'fund') {
      const ok = await this.pub.readContract({ address: this.d.token, abi: tokenAbi, functionName: 'isOperator', args: [from, this.d.lastPot] });
      // Permission for one hour, only for this contract.
      if (!ok) await this.send(from, 'setOperator', [this.d.lastPot, Number((await this.pub.getBlock()).timestamp) + 3600], this.d.token, tokenAbi);
      const e = await this.encrypt(from, [a.amount]);
      await this.send(from, 'fund', [pot, e.handles[0], e.proof]);
    } else if (a.type === 'confirm') {
      const e = await this.encrypt(from, [a.amount]);
      await this.send(from, 'confirm', [pot, e.handles[0], e.proof]);
    } else if (a.type === 'object') {
      await this.send(from, 'object', [pot, BigInt(a.index), a.reason]);
    } else if (a.type === 'close') {
      if ((await state()).phase === Phase.Open) await this.send(from, 'lock', [pot]);
      const handles = (await this.pub.readContract({ address: this.d.lastPot, abi: lastPotAbi, functionName: 'settleHandles', args: [pot] })) as readonly Hex[];
      const { checkSignaturesArgs: s } = await this.fhe.decryptPublicValuesWithSignatures({ encryptedValues: handles });
      await this.send(from, 'settle', [pot, s.abiEncodedCleartexts, s.decryptionProof]);
    } else if (a.type === 'pay') {
      const n = ((await this.pub.readContract({ address: this.d.lastPot, abi: lastPotAbi, functionName: 'getClaims', args: [pot] })) as unknown as RawClaim[]).length;
      while ((await state()).paidCount < n) await this.send(from, 'payNext', [pot, BATCH]);
    } else if (a.type === 'resolve') {
      await this.send(from, 'resolve', [pot, BigInt(a.index), a.decision]);
    } else if (a.type === 'share') {
      while ((await state()).shareRound < 3) await this.send(from, 'shareNext', [pot, BATCH]);
    } else {
      await this.send(from, 'returnRemainder', [pot]);
    }
  }

  /** A real attempt, simulated against the live contracts: the company tries to move pot money itself. */
  async tryPayFirst(from: Addr, id: number, index: number) {
    const [p, claims] = await Promise.all(['getPot', 'getClaims'].map((functionName) => this.pub.readContract({ address: this.d.lastPot, abi: lastPotAbi, functionName: functionName as 'getPot', args: [BigInt(id)] }))) as unknown as [{ pot: Hex }, RawClaim[]];
    try {
      await this.pub.simulateContract({ account: from, address: this.d.token, abi: tokenAbi, functionName: 'confidentialTransferFrom', args: [this.d.lastPot, claims[index].creditor, p.pot] });
    } catch {
      return 'Refused by the token contract. Pot money can only move through the pot, and the pot has no function that pays one chosen person.';
    }
    throw new Error('The transfer was not refused. Do not use this deployment.');
  }

  get contractUrl() {
    return this.mode === 'testnet' ? `${EXPLORER}/address/${this.d.lastPot}` : undefined;
  }

  get skipTime() {
    if (this.mode !== 'local') return undefined;
    return async (id: number) => {
      const p = await this.load(id, null, false);
      const next = p.now < p.confirmBy ? p.confirmBy : p.objectBy;
      await this.pub.request({ method: 'evm_increaseTime' as never, params: [Math.max(1, next - p.now + 1)] as never });
      await this.pub.request({ method: 'evm_mine' as never });
    };
  }

  get testMoney() {
    if (this.mode !== 'testnet') return undefined;
    return async (from: Addr) => {
      const underlying = await this.pub.readContract({ address: this.d.token, abi: tokenAbi, functionName: 'underlying' });
      const amount = 100_000_000_000n;
      await this.send(from, 'mint', [from, amount], underlying, erc20Abi);
      await this.send(from, 'approve', [this.d.token, amount], underlying, erc20Abi);
      await this.send(from, 'wrap', [from, amount], this.d.token, tokenAbi);
    };
  }
}
