import { fileURLToPath } from 'node:url';

import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, defineConfig } from 'hardhat/config';

// The compiler comes from npm (solc 0.8.27), so building needs no separate download.
const solcPath = fileURLToPath(new URL('./node_modules/solc/soljson.js', import.meta.url));
const settings = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', viaIR: true } as const;

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin],
  solidity: {
    profiles: {
      default: { version: '0.8.27', path: solcPath, settings },
      production: { version: '0.8.27', path: solcPath, settings },
    },
  },
  networks: {
    hardhatMainnet: { type: 'edr-simulated', chainType: 'l1' },
    localhost: { type: 'http', chainType: 'l1', chainId: 31337, url: 'http://127.0.0.1:8545' },
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: configVariable('BSC_TESTNET_RPC_URL'),
      accounts: [configVariable('BSC_TESTNET_PRIVATE_KEY')],
    },
  },
  verify: { etherscan: { apiKey: configVariable('ETHERSCAN_API_KEY') } },
});
