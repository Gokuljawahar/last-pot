// Writes the compiler input for BscScan's manual form ("Solidity (Standard-Json-Input)"),
// for when an API key is not available. Run after: npx hardhat build --build-profile production
import { readFile, writeFile } from 'node:fs/promises';
import { encodeAbiParameters } from 'viem';

const { buildInfoId, inputSourceName } = JSON.parse(await readFile('artifacts/contracts/LastPot.sol/LastPot.json', 'utf8'));
const { input, solcLongVersion } = JSON.parse(await readFile(`artifacts/build-info/${buildInfoId}.json`, 'utf8'));
await writeFile('artifacts/bscscan-input.json', JSON.stringify(input));
const record = JSON.parse(await readFile('web/src/deployments.json', 'utf8'))['97'];
console.log({
  file: 'artifacts/bscscan-input.json', compiler: solcLongVersion, contract: `${inputSourceName}:LastPot`, address: record?.lastPot ?? 'not deployed yet',
  constructorArguments: record && encodeAbiParameters([{ type: 'address' }, { type: 'uint64' }], [record.token, BigInt(record.minWindow)]).slice(2),
});
