# Last Pot

**When a company shuts down owing more than it has, Last Pot pays everyone the same percentage at once, without exposing anyone's salary or invoice.**

Built for the BNB Privacy Hackathon, Zama track (Confidential Onchain Finance). Amounts are encrypted with Zama's fully homomorphic encryption (FHE) on BNB Smart Chain testnet and paid in cUSDC.

**Try it: https://gokuljawahar.github.io/last-pot/** It opens in practice mode, which is a simulation and needs no wallet. **Watch the story** plays the Kiln Studio example in six steps. **Use BNB testnet** connects a browser wallet to the deployed contract.

> Status: hackathon prototype. Unaudited, test money only, and not a substitute for insolvency law or legal advice.
> Deployed on BNB testnet at [`0xFc12f0C8C72570e693F3Ebb9011d144bd225EC82`](https://testnet.bscscan.com/address/0xFc12f0C8C72570e693F3Ebb9011d144bd225EC82), with the [source verified on Sourcify](https://repo.sourcify.dev/97/0xFc12f0C8C72570e693F3Ebb9011d144bd225EC82) (exact match). A full pot has not been run there yet. Checked against the live testnet on 24 December 2026: encrypting through Zama's relayer, and decrypting an already public value with a signed proof.

## The problem

A small company runs out of money. It owes 100,000 and has 40,000 left. Whoever shouts loudest, or knows the founder, gets paid first. Publishing the list would prove it was fair, but it would also publish everyone's salary.

Last Pot fixes one rate for everybody, 40% here, and proves it without showing individual amounts.

## How it works

| Step | Who | What happens |
|---|---|---|
| 1. Open | Company | Lists creditors (public) and what it owes each (encrypted), then puts in the money that is left |
| 2. Confirm | Each creditor | Enters their own figure, encrypted. The contract compares the two without decrypting either |
| 3. Object | Creditors | Two objections hold a name nobody recognises |
| 4. Fix the rate | Anyone | Both totals are decrypted with a proof the contract checks. Rate = pot ÷ total owed |
| 5. Pay | Anyone | Creditors are paid in list order at that one rate |
| 6. Decide | Arbiter | Settles held claims. Their share was reserved, never given away |
| 7. Share | Anyone | Money from rejected claims goes to the accepted creditors |
| 8. Return | Anyone | Only after that, anything still left goes back to the company |

### When a claim is held

A claim is held for the arbiter if any one of these is true when the pot closes:

- **The creditor never confirmed.** Silence is not treated as agreement, because an invented creditor would also stay silent. A real creditor who misses the deadline does not lose their share, but gets it only after the arbiter decides.
- The creditor's figure differs from the company's.
- Two or more creditors objected to the name.

A held claim still counts in the total and its share is set aside. The arbiter can accept the company's figure, accept the creditor's (if they gave one) or reject the claim. Accepted claims are paid at the same rate as everyone else. There is no deadline for the arbiter, so choose someone who will turn up.

No function pays one chosen creditor, and the company cannot take money out until creditors have been paid. A test fails if such a function is ever added.

## Who can see what

| Data | Public | Company | That creditor | Arbiter |
|---|---|---|---|---|
| Names (wallets) on the list, timing, objections | Yes | Yes | Yes | Yes |
| Amount the company says it owes | No | Yes | Own only | Held claims only |
| Amount the creditor says | No | No | Own only | Held claims only |
| Whether the two figures match | After closing | Yes | Own only until closing | After closing |
| Amount paid to one person | No | Yes | Own only | No |
| Total in the pot, total owed, rate | After closing | Pot always, rest after closing | After closing | After closing |

### What can still leak

- Zama encrypts amounts, not addresses. Anyone can see that a wallet is on a creditor list.
- Everyone knows the total and their own claim, so all creditors but one could combine their figures to work out the last one. That is why there is a minimum of three.
- The arbiter is trusted to decide fairly and to turn up. If they never decide, held shares stay locked. They cannot take the money.
- A company could invent creditors. The public list, objections and arbiter reduce this risk but do not remove it.
- A claim above twice the company's figure counts as twice, so one absurd claim cannot dilute everyone.
- Rejected amounts stay hidden, so leftovers are shared in three rounds instead of one exact step. What remains can go back to the company at the end.
- Shares are rounded down, so a few millionths of a cUSDC stay in the contract for good.
- Last Pot treats every creditor equally. Insolvency law often ranks some ahead of others, so use it for a voluntary wind-down or for one class of equal creditors.

## Run it

Needs Node 22.18 or newer.

**Try it with no wallet.** Practice mode uses the same rules in your browser, without encryption.

```bash
cd web
npm install
npm run dev
```

**Test the contract**, with Zama's local FHE environment:

```bash
npm install
npm test
```

**Run the whole app against a local chain.** Use three terminals:

```bash
npm run chain
npm run deploy:local
cd web && npm run dev      # then open http://localhost:5173/?mode=local
```

The local chain mimics the encryption for speed. It enforces permissions and compute limits, but it is not real privacy.

## Deploy to BNB testnet

1. Create a **new** wallet that holds only test money, and get some tBNB from a BNB testnet faucet.
2. Store the settings in Hardhat's encrypted keystore. Never put a key in a file you commit.

   ```bash
   npx hardhat keystore set BSC_TESTNET_RPC_URL       # https://data-seed-prebsc-1-s1.bnbchain.org:8545
   npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
   npm run deploy:bsc
   ```

3. The script writes the address to `web/src/deployments.json`. Commit it, and the app shows **Use BNB testnet**.
4. Run one full pot with six wallets: the company, an arbiter and four creditors, one with a figure that does not match.

   ```bash
   npm run rehearse    # the same script on a local chain
   npm run run:bsc     # about ten minutes, writes docs/TESTNET_RUN.md
   ```

   The company is your deployer. The other five wallets are derived from its key and get a little tBNB from it, so there is nothing else to store. The script checks every payout and checks that outsiders cannot decrypt.

   Before sending anything, the script adds up the most the run can cost and stops if the company has less. At 0.1 gwei, the usual price on BNB testnet, it needs **0.000984 tBNB**, including 0.000344 sent to the other five wallets. It pays one fixed gas price and refuses to start above 0.2 gwei, where it would need 0.001968. So 0.0022 tBNB is enough for one run.
5. Publish the source code. The second value is `minWindow` from `web/src/deployments.json`.

   ```bash
   npx hardhat verify sourcify --network bscTestnet <address> 0xbD875FBC6048461f703691793049Da082CeF9e78 120    # no key needed
   npx hardhat keystore set ETHERSCAN_API_KEY    # from https://etherscan.io/apidashboard
   npx hardhat verify etherscan --network bscTestnet <address> 0xbD875FBC6048461f703691793049Da082CeF9e78 120
   ```

   BscScan uses Etherscan keys. Etherscan lists BNB testnet as a paid-plan chain, so a free key may be refused. In that case run `npm run verify:input` and use its output in the form at https://testnet.bscscan.com/verifyContract, choosing "Standard-Json-Input".
6. Host the web app. `.github/workflows/pages.yml` tests, builds and publishes `web/` to GitHub Pages on every push to `main`. Any other static host works too: build command `npm run build`, output folder `dist`.

The token is Zama's [cUSDCMock](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78). **Get test money** in the app mints and wraps some.

## Limits

20 creditors per pot. Zama caps FHE work per transaction, so payouts go in batches of three. Simulated on 24 December 2026 against the live cUSDCMock and Zama's live limits on BNB testnet, four creditors fit in one call. Five fit when paying, but not when sharing leftovers.

| Call, measured locally | Gas | FHE compute | Depth |
|---|---|---|---|
| Open a pot with 20 creditors | 7.7M | 3.0M | 0.15M |
| Pay 4 creditors | 1.5M | 4.9M | 2.7M |
| Share leftovers with 4 creditors | 2.1M | 8.3M | 3.9M |

## Layout

```
contracts/LastPot.sol        the contract
contracts/test/              mock token, local tests only
test/LastPot.ts              contract tests
scripts/deploy.ts            local and BNB testnet deployment
scripts/full-run.ts          one full pot with six wallets, local or testnet
web/src/chain.ts             talks to the contract and Zama's relayer
web/src/practice.ts          the same rules, simulated in the browser
web/src/story.ts             the six-step example, played with those rules
docs/DEMO.md                 three-minute video script
docs/CHECKLIST.md            what is left before submitting
```

MIT licence. The contract was written from scratch for this hackathon, with AI assistance. It uses Zama's FHE library.
