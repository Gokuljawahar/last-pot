// Runs one whole pot with six wallets: company, arbiter and four creditors, one of whom enters a
// mismatched figure. On BNB testnet it uses Zama's live relayer. Locally it is a rehearsal.
//
//   npm run rehearse          local, about ten seconds
//   npm run run:bsc           BNB testnet, about ten minutes. Needs npm run deploy:bsc first
//   POT_ID=3 npm run run:bsc  carry on with a pot from an interrupted run
//
// The company is your deployer. The other five wallets are derived from its key, so there is
// nothing else to store and a second run finds the same wallets. Use test-only keys.
import { readFile, writeFile } from 'node:fs/promises';

import { network } from 'hardhat';
import {
  concat, createPublicClient, createWalletClient, custom, formatEther, http, keccak256, parseAbi, parseEther, parseEventLogs,
  stringToHex, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { bscTestnet, hardhat, sepolia } from 'viem/chains';

import { lastPotAbi as abi } from '../web/src/abi.ts';

const UNIT = 1_000_000n;
const FUNDED = 40_000n * UNIT;
const CREDITORS = ['Ana', 'Bala', 'Chitra', 'Divya'] as const;
const OWED = [50_000n, 30_000n, 15_000n, 5_000n].map((v) => v * UNIT);
const SAYS = [50_000n, 30_000n, 18_000n, 5_000n].map((v) => v * UNIT); // Chitra does not match
const ACCEPT_CREDITOR = 2;
const tokenAbi = parseAbi([
  'function mint(address to, uint64 amount)', 'function setOperator(address operator, uint48 until)',
  'function underlying() view returns (address)', 'function wrap(address to, uint256 amount) returns (bytes32)',
]);
const erc20Abi = parseAbi(['function mint(address to, uint256 amount)', 'function approve(address spender, uint256 amount) returns (bool)']);

/** The part of Zama's client this script uses. */
type Fhe = {
  encryptValues(p: object): Promise<{ encryptedValues: readonly string[]; inputProof: Hex }>;
  decryptPublicValuesWithSignatures(p: object): Promise<{ checkSignaturesArgs: { abiEncodedCleartexts: Hex; decryptionProof: Hex } }>;
  generateTransportKeyPair(): Promise<unknown>;
  signDecryptionPermit(p: object): Promise<unknown>;
  decryptValues(p: object): Promise<readonly { value: unknown }[]>;
};

const connection = await network.create();
const local = connection.networkName !== 'bscTestnet';
const chain = local ? hardhat : bscTestnet;
const rpc = custom({ request: (r: unknown) => connection.provider.request(r as never) } as never, { retryCount: 3 });
const pub = createPublicClient({ chain, transport: rpc, pollingInterval: local ? 50 : 1500 });
if ((await pub.getChainId()) !== chain.id) throw new Error(`Expected chain ${chain.id}. Check the RPC URL.`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines: string[] = [];
const say = (text: string) => { console.log(text); lines.push(text); };
const check = (ok: boolean, text: string) => { if (!ok) throw new Error(`CHECK FAILED: ${text}`); say(`- OK: ${text}`); };

// ---------------------------------------------------------------- wallets and contract
const accounts = (connection.networkConfig as unknown as { accounts: { getHexString(): Promise<string> }[] }).accounts;
const companyKey = (local ? keccak256(stringToHex('last-pot local rehearsal')) : await accounts[0].getHexString()) as Hex;
const derive = (role: string) => privateKeyToAccount(keccak256(concat([companyKey, stringToHex(`last-pot test wallet: ${role}`)])));
const company = privateKeyToAccount(companyKey);
const arbiter = derive('arbiter');
const people = CREDITORS.map((name) => derive(name));

let lastPot: Address;
let token: Address;
let minWindow = 60;
let fhe: Fhe;
if (local) {
  const [rich] = await connection.viem.getWalletClients();
  await rich.sendTransaction({ to: company.address, value: parseEther('10') });
  token = (await connection.viem.deployContract('ConfidentialUSDMock')).address;
  lastPot = (await connection.viem.deployContract('LastPot', [token, 60n])).address;
  fhe = connection.fhevm.client as unknown as Fhe;
} else {
  const record = JSON.parse(await readFile('web/src/deployments.json', 'utf8'))['97'];
  if (!record) throw new Error('No BNB testnet deployment recorded. Run npm run deploy:bsc first.');
  ({ lastPot, token, minWindow } = record);
  const [{ createFhevmClient, setFhevmRuntimeConfig }, chains] = await Promise.all([import('@fhevm/sdk/viem'), import('@fhevm/sdk/chains')]);
  setFhevmRuntimeConfig({ singleThread: true });
  // Zama publishes its encryption key on Ethereum, so the SDK checks it there (Sepolia for testnets).
  const eth = createPublicClient({ chain: sepolia, transport: http('https://ethereum-sepolia-rpc.publicnode.com') });
  const client = createFhevmClient({ publicClient: pub as never, chain: chains.bscTestnet, options: { keyVerification: { chain: chains.sepolia, client: eth as never } } });
  await client.ready;
  fhe = client as unknown as Fhe;
}

const walletOf = (account: PrivateKeyAccount) => createWalletClient({ account, chain, transport: rpc });
async function mined(hash: Hex, label: string) {
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
  say(local ? `- ${label}` : `- ${label}: [transaction](https://testnet.bscscan.com/tx/${hash})`);
  return receipt;
}
async function send(from: PrivateKeyAccount, functionName: string, args: readonly unknown[], label: string, address = lastPot, useAbi: unknown = abi) {
  const { request } = await pub.simulateContract({ account: from, address, abi: useAbi, functionName, args } as never);
  return mined(await walletOf(from).writeContract(request as never), label);
}
async function encrypt(user: Address, values: bigint[]) {
  const r = await patiently('Encrypting', () => fhe.encryptValues({ values: values.map((value) => ({ type: 'euint64', value })), contractAddress: lastPot, userAddress: user }));
  return { handles: r.encryptedValues as Hex[], proof: r.inputProof };
}
/** Zama needs a little time to compute results and to see new permissions. */
async function patiently<T>(label: string, job: () => Promise<T>, tries = local ? 1 : 12): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await job();
    } catch (e) {
      if (i >= tries) throw e;
      console.log(`  ${label}: not ready (${(e as Error).message.split('\n')[0].slice(0, 120)}). Trying again.`);
      await sleep(10_000);
    }
  }
}
async function reader(account: PrivateKeyAccount) {
  const keys = await fhe.generateTransportKeyPair();
  const signedPermit = await fhe.signDecryptionPermit({
    contractAddresses: [lastPot], startTimestamp: Math.floor(Date.now() / 1000) - 60, durationSeconds: 86_400,
    signerAddress: account.address, signer: account, transportKeyPair: keys,
  });
  return async (handles: Hex[]) =>
    (await fhe.decryptValues({ encryptedValues: handles, contractAddress: lastPot, transportKeyPair: keys, signedPermit })).map((v) => BigInt(v.value as bigint));
}
async function refused(job: () => Promise<unknown>): Promise<string | null> {
  try {
    await job();
    return null;
  } catch (e) {
    const message = (e as Error).message.split('\n')[0].slice(0, 160);
    // A network error must not pass for a refusal.
    if (!/not (authorized|allowed)/.test(message)) throw e;
    return message;
  }
}
const read = (functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: lastPot, abi, functionName, args } as never) as Promise<any>;

// ---------------------------------------------------------------- the run
say(`Contract ${lastPot}`);
say(`Company ${company.address}`);
say(`Arbiter ${arbiter.address}`);
people.forEach((p, i) => say(`${CREDITORS[i]} ${p.address}`));

say('\n## 1. Set up');
const gasPrice = await pub.getGasPrice();
const target = 2_000_000n * gasPrice * 2n;
for (const [name, to] of [['arbiter', arbiter], ...people.map((p, i) => [CREDITORS[i], p] as const)] as [string, PrivateKeyAccount][]) {
  const has = await pub.getBalance({ address: to.address });
  if (has < target / 2n) await mined(await walletOf(company).sendTransaction({ to: to.address, value: target - has }), `Gas money for ${name}, ${formatEther(target - has)} BNB`);
}

let id = process.env.POT_ID ? BigInt(process.env.POT_ID) : 0n;
if (!id) {
  const e = await encrypt(company.address, OWED);
  const now = Number((await pub.getBlock()).timestamp);
  const confirmBy = now + Math.max(minWindow, 360) + 30;
  const receipt = await send(company, 'createPot', ['Kiln Studio', arbiter.address, BigInt(confirmBy), BigInt(confirmBy + minWindow), people.map((p) => p.address), e.handles, e.proof], 'Company opens the pot');
  id = parseEventLogs({ abi, logs: receipt.logs, eventName: 'PotCreated' })[0].args.potId;
  say(`- Pot ${id}. If this run stops, continue with POT_ID=${id}`);
}
let pot = await read('getPot', [id]);
let claims = (await read('getClaims', [id])) as any[];
if (pot.company.toLowerCase() !== company.address.toLowerCase() || claims.some((c, i) => c.creditor.toLowerCase() !== people[i]?.address.toLowerCase())) {
  throw new Error(`Pot ${id} was not made by this script with this key.`);
}

if (pot.phase === 1) {
  const waiting = CREDITORS.map((_, i) => i).filter((i) => !claims[i].confirmed);
  if (waiting.length && Number((await pub.getBlock()).timestamp) < Number(pot.confirmBy)) {
    say('\n## 2. Creditors confirm');
    for (const i of waiting) {
      const e = await encrypt(people[i].address, [SAYS[i]]);
      await send(people[i], 'confirm', [id, e.handles[0], e.proof], `${CREDITORS[i]} confirms${SAYS[i] !== OWED[i] ? ', with a figure that does not match' : ''}`);
    }
  }
  // Resuming must not fund twice, so look for money that has already moved.
  const readPot = await reader(company);
  const [inPot] = await patiently('Reading the pot', () => readPot([pot.pot]));
  if (inPot === 0n) {
    say('\n## 3. Company puts in 40,000');
    if (local) {
      await send(company, 'mint', [company.address, FUNDED], 'Test money', token, tokenAbi);
    } else {
      const underlying = await pub.readContract({ address: token, abi: tokenAbi, functionName: 'underlying' });
      await send(company, 'mint', [company.address, FUNDED], 'Mint test USDC', underlying, erc20Abi);
      await send(company, 'approve', [token, FUNDED], 'Allow the wrapper', underlying, erc20Abi);
      await send(company, 'wrap', [company.address, FUNDED], 'Wrap it into cUSDCMock', token, tokenAbi);
    }
    await send(company, 'setOperator', [lastPot, Number((await pub.getBlock()).timestamp) + 3600], 'Let the pot collect it', token, tokenAbi);
    const e = await encrypt(company.address, [FUNDED]);
    await send(company, 'fund', [id, e.handles[0], e.proof], 'Fund the pot');
  }

  say('\n## 4. Close and fix the rate');
  if (local) {
    await connection.networkHelpers.time.increaseTo(Number(pot.objectBy) + 1);
  } else {
    for (let left = 1; left > 0;) {
      left = Number(pot.objectBy) - Number((await pub.getBlock()).timestamp);
      if (left > 0) { console.log(`  Waiting ${left}s for both windows to close.`); await sleep(Math.min(left + 2, 30) * 1000); }
    }
  }
  await send(company, 'lock', [id], 'Lock');
  pot = await read('getPot', [id]);
}
if (pot.phase === 2) {
  const handles = await read('settleHandles', [id]);
  const { checkSignaturesArgs: s } = await patiently('Public decryption', () => fhe.decryptPublicValuesWithSignatures({ encryptedValues: [...handles] }));
  say(`- OK: Zama decrypted the totals publicly and signed them, ${s.decryptionProof.length / 2 - 1} bytes of proof`);
  await send(company, 'settle', [id, s.abiEncodedCleartexts, s.decryptionProof], 'Settle, with the proof checked by the contract');
  pot = await read('getPot', [id]);
}
check(pot.totalPot === FUNDED, 'the public pot is 40,000');
check(pot.totalClaims === 103_000n * UNIT, 'the public total is 103,000, counting the higher figure for the disputed claim');

say('\n## 5. Pay');
while ((pot = await read('getPot', [id])).paidCount < CREDITORS.length) await send(company, 'payNext', [id, 3], 'Pay the next creditors');
claims = await read('getClaims', [id]);
check(claims.map((c) => c.held).join() === 'false,false,true,false', 'only Chitra is held');

say('\n## 6. The arbiter reads the disputed claim and decides');
const asArbiter = await reader(arbiter);
const both = await patiently('Arbiter decryption', () => asArbiter([claims[2].companyFigure, claims[2].creditorFigure]));
check(both[0] === OWED[2] && both[1] === SAYS[2], 'the arbiter can read both disputed figures, 15,000 and 18,000');
if (claims[2].decision === 0) await send(arbiter, 'resolve', [id, 2n, ACCEPT_CREDITOR], "Accept Chitra's figure and pay it at the same rate");
claims = await read('getClaims', [id]);

say('\n## 7. Who can read what');
for (const [i, person] of people.entries()) {
  const [paid] = await patiently(`${CREDITORS[i]} decryption`, async () => (await reader(person))([claims[i].paid]));
  check(paid === (SAYS[i] * FUNDED) / pot.totalClaims, `${CREDITORS[i]} decrypts their own payout, ${(Number(paid) / 1e6).toFixed(2)}`);
}
const nosy = await refused(async () => (await reader(people[0]))([claims[1].paid]));
check(nosy !== null, `Ana cannot read Bala's payout (${nosy})`);
const outsider = await refused(() => fhe.decryptPublicValuesWithSignatures({ encryptedValues: [claims[1].paid] }));
check(outsider !== null, `the public cannot read Bala's payout (${outsider})`);
const undisputed = await refused(() => asArbiter([claims[0].companyFigure]));
check(undisputed !== null, `the arbiter cannot read an undisputed claim (${undisputed})`);
say('\nEverything passed.');

if (!local) {
  await writeFile('docs/TESTNET_RUN.md', `# A full pot on BNB testnet\n\nWritten by \`npm run run:bsc\` on ${new Date().toISOString().slice(0, 10)}. Test money only.\n\n${lines.join('\n')}\n`);
  console.log('Wrote docs/TESTNET_RUN.md');
}
process.exit(0);
