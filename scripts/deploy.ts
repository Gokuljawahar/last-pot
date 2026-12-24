// Deploys LastPot. On BNB testnet it uses Zama's cUSDCMock. Locally it also deploys a mock token
// and gives every test account some money.
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { network } from 'hardhat';
import { getAddress, type Address } from 'viem';

const CUSDC_MOCK_BSC_TESTNET: Address = '0xbD875FBC6048461f703691793049Da082CeF9e78';

const connection = await network.create();
const { viem } = connection;
const client = await viem.getPublicClient();
const chainId = await client.getChainId();
const local = chainId === 31337;
if (!local && chainId !== 97) throw new Error(`Refusing to deploy to chain ${chainId}: use BNB testnet (97) or local.`);

const wallets = await viem.getWalletClients();
if (!local && (await client.getBalance({ address: wallets[0].account.address })) === 0n) {
  throw new Error(`${wallets[0].account.address} has no tBNB. Get some from a BNB testnet faucet first.`);
}

let token = CUSDC_MOCK_BSC_TESTNET;
if (local) {
  const mock = await viem.deployContract('ConfidentialUSDMock');
  token = getAddress(mock.address);
  await mock.write.mint([wallets[0].account.address, 1_000_000_000_000n]);
} else if ((await client.getCode({ address: token })) === undefined) {
  throw new Error('cUSDCMock was not found on this network. Check the RPC URL.');
}

// The shortest allowed window. Two minutes keeps a live demo possible; use days for real use.
const minWindow = BigInt(process.env.MIN_WINDOW_SECONDS ?? (local ? 60 : 120));
const pot = await viem.deployContract('LastPot', [token, minWindow]);
const record = { chainId, lastPot: getAddress(pot.address), token, minWindow: Number(minWindow) };
console.log(record);

if (local) {
  const { fhevm } = connection;
  await mkdir('web/public', { recursive: true });
  await writeFile('web/public/local.json', JSON.stringify({ ...record, fhevmChain: fhevm.client.chain }, null, 2));
  console.log('Wrote web/public/local.json. Open the app with ?mode=local');
} else {
  const file = 'web/src/deployments.json';
  const all = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  all[String(chainId)] = record;
  await writeFile(file, JSON.stringify(all, null, 2) + '\n');
  console.log(`Wrote ${file}. Explorer: https://testnet.bscscan.com/address/${record.lastPot}`);
}
