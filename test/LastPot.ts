import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { encodeAbiParameters, type Address, type Hex } from 'viem';

// Amounts use 6 decimals, like cUSDCMock.
const M = 1_000_000n;
const HOUR = 3600;
const BATCH = Number(process.env.BATCH ?? 4);
const Decision = { CompanyFigure: 1, CreditorFigure: 2, Reject: 3 } as const;

void describe('LastPot', async function () {
  const { viem, fhevm, networkHelpers } = await network.create();
  const wallets = await viem.getWalletClients();
  const [company, arbiter, ana, bala, chitra, divya, eve] = wallets;
  const acct = (w: (typeof wallets)[number]): Address => w.account.address;

  async function encrypt(contract: Address, user: Address, values: bigint[]) {
    const r = await fhevm.client.encryptValues({
      values: values.map((value) => ({ type: 'euint64', value })),
      contractAddress: contract,
      userAddress: user,
    });
    return { handles: r.encryptedValues as unknown as Hex[], proof: r.inputProof as Hex };
  }

  async function setup(owed: bigint[], creditors = [ana, bala, chitra, divya].slice(0, owed.length)) {
    const token = await viem.deployContract('ConfidentialUSDMock');
    const pot = await viem.deployContract('LastPot', [token.address, 60n]);
    await token.write.mint([acct(company), 1_000_000n * M]);
    await token.write.setOperator([pot.address, 2 ** 40], { account: company.account });
    const now = await networkHelpers.time.latest();
    const e = await encrypt(pot.address, acct(company), owed);
    await pot.write.createPot(
      ['Acme', acct(arbiter), BigInt(now + HOUR), BigInt(now + 2 * HOUR), creditors.map(acct), e.handles, e.proof],
      { account: company.account },
    );
    const as = {
      confirm: async (w: (typeof wallets)[number], amount: bigint) => {
        const x = await encrypt(pot.address, acct(w), [amount]);
        return pot.write.confirm([1n, x.handles[0], x.proof], { account: w.account });
      },
      fund: async (amount: bigint, w = company) => {
        const x = await encrypt(pot.address, acct(w), [amount]);
        return pot.write.fund([1n, x.handles[0], x.proof], { account: w.account });
      },
      proof: async () => {
        const handles = await pot.read.settleHandles([1n]);
        const r = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [...handles] });
        return r.checkSignaturesArgs as { abiEncodedCleartexts: Hex; decryptionProof: Hex };
      },
      close: async () => {
        await networkHelpers.time.increase(2 * HOUR + 1);
        await pot.write.lock([1n]);
        const a = await as.proof();
        await pot.write.settle([1n, a.abiEncodedCleartexts, a.decryptionProof]);
      },
      balance: async (w: (typeof wallets)[number]) => {
        const h = await token.read.confidentialBalanceOf([acct(w)]);
        return BigInt(h) === 0n ? 0n : fhevm.cleartextDb.readUint64({ euint64: h });
      },
      potBalance: async () => fhevm.cleartextDb.readUint64({ euint64: await token.read.confidentialBalanceOf([pot.address]) }),
    };
    return { token, pot, ...as };
  }

  void it('pays everyone the same percentage: 10 lakh owed, 4 lakh left, 40% each', async () => {
    const owed = [500_000n * M, 300_000n * M, 150_000n * M, 50_000n * M];
    const t = await setup(owed);
    await t.fund(400_000n * M);
    for (const [i, w] of [ana, bala, chitra, divya].entries()) await t.confirm(w, owed[i]);
    await t.close();
    const view = await t.pot.read.getPot([1n]);
    assert.equal(view.totalPot, 400_000n * M);
    assert.equal(view.totalClaims, 1_000_000n * M);
    assert.equal(view.heldOpen, 0);
    await t.pot.write.payNext([1n, 4]);
    for (const [i, w] of [ana, bala, chitra, divya].entries()) assert.equal(await t.balance(w), (owed[i] * 4n) / 10n);
    assert.equal(await t.potBalance(), 0n);
  });

  void it('pays in full when the pot covers everything, and returns the rest to the company', async () => {
    const t = await setup([100n * M, 200n * M, 300n * M]);
    await t.fund(1000n * M);
    await t.confirm(ana, 100n * M);
    await t.confirm(bala, 200n * M);
    await t.confirm(chitra, 300n * M);
    await t.close();
    await assert.rejects(t.pot.write.returnRemainder([1n]), /StillPending/);
    await t.pot.write.payNext([1n, 10]);
    assert.equal((await t.pot.read.getPot([1n])).remainderReturned, false);
    const before = await t.balance(company);
    await t.pot.write.returnRemainder([1n]);
    assert.equal((await t.pot.read.getPot([1n])).remainderReturned, true);
    assert.equal(await t.balance(chitra), 300n * M);
    assert.equal((await t.balance(company)) - before, 400n * M);
    await t.pot.write.returnRemainder([1n]);
    assert.equal((await t.balance(company)) - before, 400n * M, 'a second call moves nothing');
  });

  void it('holds back a mismatch, then pays the figure the arbiter accepts at the same rate', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M]);
    await t.fund(175n * M);
    await t.confirm(ana, 100n * M);
    await t.confirm(bala, 100n * M);
    await t.confirm(chitra, 150n * M); // the company says 100
    await t.close();
    const claims = await t.pot.read.getClaims([1n]);
    assert.deepEqual(claims.map((c) => c.held), [false, false, true]);
    await t.pot.write.payNext([1n, 3]);
    assert.equal(await t.balance(ana), 50n * M);
    assert.equal(await t.balance(chitra), 0n);
    await assert.rejects(t.pot.write.resolve([1n, 2n, Decision.CreditorFigure]), /NotAllowed/);
    await t.pot.write.resolve([1n, 2n, Decision.CreditorFigure], { account: arbiter.account });
    assert.equal(await t.balance(chitra), 75n * M);
    await assert.rejects(t.pot.write.resolve([1n, 2n, Decision.Reject], { account: arbiter.account }), /AlreadyDone/);
  });

  void it('shares the money of an invented creditor among the real ones', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M, 100n * M]);
    await t.fund(200n * M);
    for (const w of [ana, bala, chitra, divya]) await t.confirm(w, 100n * M);
    await t.pot.write.object([1n, 3n, 'Never worked here'], { account: ana.account });
    await t.pot.write.object([1n, 3n, 'Unknown vendor'], { account: bala.account });
    await assert.rejects(t.pot.write.object([1n, 3n, 'again'], { account: ana.account }), /AlreadyDone/);
    await assert.rejects(t.pot.write.object([1n, 3n, 'me'], { account: divya.account }), /NotAllowed/);
    await assert.rejects(t.pot.write.object([1n, 3n, 'outsider'], { account: eve.account }), /NotAllowed/);
    await t.close();
    await t.pot.write.payNext([1n, 4]);
    assert.equal(await t.balance(divya), 0n);
    await assert.rejects(t.pot.write.shareNext([1n, 4]), /StillPending/);
    await t.pot.write.resolve([1n, 3n, Decision.Reject], { account: arbiter.account });
    for (let r = 0; r < 3; r++) await t.pot.write.shareNext([1n, 4]);
    await assert.rejects(t.pot.write.shareNext([1n, 4]), /AlreadyDone/);
    // Ideal is 66.67 each. Three rounds reach 66.40.
    for (const w of [ana, bala, chitra]) {
      const got = await t.balance(w);
      assert.ok(got > 66n * M && got < 66_666_667n, `got ${got}`);
    }
    assert.equal(await t.balance(divya), 0n);
  });

  void it('gives the same result when leftover rounds are split over several calls', async () => {
    const run = async (step: number) => {
      const t = await setup([70n * M, 110n * M, 90n * M, 130n * M]);
      await t.fund(200n * M);
      for (const [w, a] of [[ana, 70n], [bala, 110n], [chitra, 90n]] as const) await t.confirm(w, a * M);
      await t.close(); // divya never confirmed, so she is held
      while ((await t.pot.read.getPot([1n])).paidCount < 4) await t.pot.write.payNext([1n, step]);
      await t.pot.write.resolve([1n, 3n, Decision.Reject], { account: arbiter.account });
      while ((await t.pot.read.getPot([1n])).shareRound < 3) await t.pot.write.shareNext([1n, step]);
      return Promise.all([ana, bala, chitra].map(t.balance));
    };
    assert.deepEqual(await run(1), await run(4));
  });

  void it('stops one absurd claim from diluting everyone else', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M]);
    await t.fund(200n * M);
    await t.confirm(ana, 100n * M);
    await t.confirm(bala, 100n * M);
    await t.confirm(chitra, 2n ** 64n - 1n);
    await t.close();
    assert.equal((await t.pot.read.getPot([1n])).totalClaims, 400n * M, 'counted at twice the company figure');
  });

  void it('closes safely when every claim is zero, and gives the money back', async () => {
    const t = await setup([0n, 0n, 0n]);
    await t.fund(50n * M);
    for (const w of [ana, bala, chitra]) await t.confirm(w, 0n);
    await t.close();
    await t.pot.write.payNext([1n, 3]);
    const before = await t.balance(company);
    await t.pot.write.returnRemainder([1n]);
    assert.equal(await t.balance(ana), 0n);
    assert.equal((await t.balance(company)) - before, 50n * M);
  });

  void it('does not count money that never arrived', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M]);
    await t.fund(2_000_000n * M); // more than the company holds
    for (const w of [ana, bala, chitra]) await t.confirm(w, 100n * M);
    await t.close();
    assert.equal((await t.pot.read.getPot([1n])).totalPot, 0n);
    await t.pot.write.payNext([1n, 3]);
    assert.equal(await t.balance(ana), 0n);
  });

  void it('rejects a settlement with changed numbers', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M]);
    await t.fund(150n * M);
    for (const w of [ana, bala, chitra]) await t.confirm(w, 100n * M);
    await networkHelpers.time.increase(2 * HOUR + 1);
    await t.pot.write.lock([1n]);
    const a = await t.proof();
    const forged = encodeAbiParameters(
      [{ type: 'uint64' }, { type: 'uint64' }, { type: 'bool' }, { type: 'bool' }, { type: 'bool' }],
      [300n * M, 300n * M, true, true, true],
    );
    await assert.rejects(t.pot.write.settle([1n, forged, a.decryptionProof]));
    await assert.rejects(t.pot.write.settle([1n, '0x', a.decryptionProof]), /BadProofLength/);
  });

  void it('keeps individual figures private', async () => {
    const t = await setup([100n * M, 200n * M, 300n * M]);
    await t.fund(300n * M);
    await t.confirm(ana, 100n * M);
    await t.confirm(bala, 200n * M);
    await t.confirm(chitra, 300n * M);
    await t.close();
    await t.pot.write.payNext([1n, 3]);
    const [a] = await t.pot.read.getClaims([1n]);
    const read = (euint64: Hex, w: (typeof wallets)[number]) =>
      fhevm.helpers.decryptUint64({ euint64, contractAddress: t.pot.address, userAddress: acct(w) });
    assert.equal(await read(a.companyFigure, ana), 100n * M);
    assert.equal(await read(a.paid, ana), 50n * M);
    assert.equal(await read(a.companyFigure, company), 100n * M);
    await assert.rejects(read(a.companyFigure, bala));
    await assert.rejects(read(a.paid, eve));
    await assert.rejects(read(a.companyFigure, arbiter), 'the arbiter only sees held claims');
    await assert.rejects(fhevm.helpers.decryptPublicUint64({ euint64: a.companyFigure }));
  });

  void it('lets the arbiter read held claims only', async () => {
    const t = await setup([100n * M, 200n * M, 300n * M]);
    await t.fund(300n * M);
    await t.confirm(ana, 90n * M);
    await t.confirm(bala, 200n * M);
    await t.confirm(chitra, 300n * M);
    await t.close();
    const [a, b] = await t.pot.read.getClaims([1n]);
    const read = (euint64: Hex) =>
      fhevm.helpers.decryptUint64({ euint64, contractAddress: t.pot.address, userAddress: acct(arbiter) });
    assert.equal(await read(a.companyFigure), 100n * M);
    assert.equal(await read(a.creditorFigure), 90n * M);
    await assert.rejects(read(b.companyFigure));
  });

  void it('enforces the windows and the creditor list rules', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M]);
    await assert.rejects(t.pot.write.lock([1n]), /WindowOpen/);
    await assert.rejects(t.pot.write.payNext([1n, 1]), /WrongPhase/);
    await assert.rejects(t.confirm(eve, 1n), /NotAllowed/);
    await t.confirm(ana, 100n * M);
    await assert.rejects(t.confirm(ana, 100n * M), /AlreadyDone/);
    const x = await encrypt(t.pot.address, acct(arbiter), [50n * M]);
    await t.pot.write.addCreditor([1n, acct(eve), x.handles[0], x.proof], { account: arbiter.account });
    const y = await encrypt(t.pot.address, acct(eve), [50n * M]);
    await assert.rejects(t.pot.write.addCreditor([1n, acct(divya), y.handles[0], y.proof], { account: eve.account }), /NotAllowed/);
    await networkHelpers.time.increase(HOUR + 1);
    await assert.rejects(t.confirm(bala, 100n * M), /WindowClosed/);
    await assert.rejects(setup([1n, 1n], [ana, bala]), /BadCreditorCount/);
    await assert.rejects(setup([1n, 1n, 1n], [ana, ana, bala]), /BadCreditor/);
    await assert.rejects(setup([1n, 1n, 1n], [ana, bala, arbiter]), /BadCreditor/);
    await assert.rejects(setup([1n, 1n, 1n], [ana, bala, company]), /BadCreditor/);
  });

  void it('works with the maximum of 20 creditors inside the FHE compute limits', async () => {
    const others: Address[] = ['0x00000000000000000000000000000000000a1101', '0x00000000000000000000000000000000000a1102'];
    const list = [...wallets.slice(2, 20).map(acct), ...others];
    const token = await viem.deployContract('ConfidentialUSDMock');
    const pot = await viem.deployContract('LastPot', [token.address, 60n]);
    await token.write.mint([acct(company), 10_000n * M]);
    await token.write.setOperator([pot.address, 2 ** 40], { account: company.account });
    const now = await networkHelpers.time.latest();
    const e = await encrypt(pot.address, acct(company), list.map(() => 100n * M));
    const costs: Record<string, string> = {};
    const track = async (name: string, hash: Promise<Hex>) => {
      const h = await hash;
      const client = await viem.getPublicClient();
      const { globalHCU, maxHCUDepth } = await fhevm.computeTransactionHCU(h);
      const gas = (await client.waitForTransactionReceipt({ hash: h })).gasUsed;
      costs[name] = `gas ${gas}, FHE compute ${globalHCU}, depth ${maxHCUDepth}`;
    };
    await track('createPot(20)', pot.write.createPot(
      ['Big', acct(arbiter), BigInt(now + HOUR), BigInt(now + 2 * HOUR), list, e.handles, e.proof], { account: company.account }));
    const f = await encrypt(pot.address, acct(company), [1000n * M]);
    await pot.write.fund([1n, f.handles[0], f.proof], { account: company.account });
    for (const w of wallets.slice(2, 20)) {
      const x = await encrypt(pot.address, acct(w), [100n * M]);
      await pot.write.confirm([1n, x.handles[0], x.proof], { account: w.account });
    }
    await networkHelpers.time.increase(2 * HOUR + 1);
    await track('lock(20)', pot.write.lock([1n]));
    const r = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [...(await pot.read.settleHandles([1n]))] });
    const a = r.checkSignaturesArgs as { abiEncodedCleartexts: Hex; decryptionProof: Hex };
    await track('settle(20)', pot.write.settle([1n, a.abiEncodedCleartexts, a.decryptionProof]));
    while ((await pot.read.getPot([1n])).paidCount < 20) await track('payNext(BATCH)', pot.write.payNext([1n, BATCH]));
    for (const i of [18n, 19n]) await track('resolve', pot.write.resolve([1n, i, Decision.Reject], { account: arbiter.account }));
    while ((await pot.read.getPot([1n])).shareRound < 3) await track('shareNext(BATCH)', pot.write.shareNext([1n, BATCH]));
    assert.ok((await fhevm.cleartextDb.readUint64({ euint64: await token.read.confidentialBalanceOf([list[0]]) })) > 55n * M);
    for (const [k, v] of Object.entries(costs)) console.log(`${k}: ${v}`);
  });

  void it('has no function that could pay a chosen creditor first', async () => {
    const t = await setup([100n * M, 100n * M, 100n * M]);
    const writes = t.pot.abi.filter((f) => f.type === 'function' && f.stateMutability === 'nonpayable');
    assert.deepEqual(writes.map((f) => ('name' in f ? f.name : '')).sort(), [
      'addCreditor', 'confirm', 'createPot', 'fund', 'lock', 'object', 'payNext', 'resolve', 'returnRemainder', 'settle', 'shareNext',
    ]);
  });

  void it('never pays out more than the pot, over random cases', async () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let k = 0; k < 6; k++) {
      const owed = [0, 0, 0, 0].map(() => BigInt(1 + rnd(900_000_000)));
      const t = await setup(owed);
      const funded = BigInt(1 + rnd(2_000_000_000));
      await t.fund(funded);
      const ws = [ana, bala, chitra, divya];
      for (const [i, w] of ws.entries()) if (rnd(5)) await t.confirm(w, rnd(4) ? owed[i] : BigInt(1 + rnd(900_000_000)));
      await t.close();
      await t.pot.write.payNext([1n, 4]);
      const claims = await t.pot.read.getClaims([1n]);
      for (const [i, c] of claims.entries()) {
        if (!c.held) continue;
        const d = c.confirmed ? 1 + rnd(3) : [1, 3][rnd(2)];
        await t.pot.write.resolve([1n, BigInt(i), d], { account: arbiter.account });
      }
      const p = await t.pot.read.getPot([1n]);
      if (p.totalPot < p.totalClaims) for (let r = 0; r < 3; r++) await t.pot.write.shareNext([1n, 4]);
      let paid = 0n;
      for (const [i, w] of ws.entries()) {
        const got = await t.balance(w);
        assert.ok(got <= owed[i] * 2n, 'never above the capped claim');
        paid += got;
      }
      const before = await t.balance(company);
      await t.pot.write.returnRemainder([1n]);
      const back = (await t.balance(company)) - before;
      const dust = await t.potBalance();
      assert.equal(paid + back + dust, funded, 'every unit is accounted for');
      assert.ok(dust <= 8n, `only rounding dust may stay, got ${dust}`);
    }
  });
});
