import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Decision, UNIT, canReturnRemainder, money, parseMoney, pct, rate } from './model.ts';
import { PEOPLE, PracticeBackend } from './practice.ts';
import { buildStory } from './story.ts';

const [founder, ana, bala, chitra, divya, arbiter] = PEOPLE.map((p) => p.address);

test('money parses and prints', () => {
  assert.equal(parseMoney('40,000'), 40_000n * UNIT);
  assert.equal(parseMoney('12.5'), 12_500_000n);
  assert.equal(parseMoney('-1'), null);
  assert.equal(money(19_999_980_000n), '19,999.98');
  assert.equal(pct(3883), '38.83%');
});

test('40,000 left of 100,000 owed pays everyone 40%', async () => {
  const b = new PracticeBackend();
  await b.act(founder, 1, { type: 'fund', amount: 40_000n * UNIT });
  for (const [who, owed] of [[ana, 50_000n], [bala, 30_000n], [chitra, 15_000n], [divya, 5_000n]] as const) await b.act(who, 1, { type: 'confirm', amount: owed * UNIT });
  await assert.rejects(b.act(founder, 1, { type: 'close' }));
  await b.skipTime(1);
  await b.skipTime(1);
  await b.act(ana, 1, { type: 'close' });
  await b.act(ana, 1, { type: 'pay' });
  const p = await b.load(1, founder);
  assert.equal(rate(p), 4000);
  assert.deepEqual(p.claims.map((c) => c.paid), [20_000n, 12_000n, 6_000n, 2_000n].map((x) => x * UNIT));
  const pub = await b.load(1, null);
  assert.ok(pub.claims.every((c) => c.company === undefined && c.paid === undefined), 'the public sees no figures');
});

test('a surplus goes back to the company once everyone is paid in full', async () => {
  const b = new PracticeBackend();
  await b.act(founder, 1, { type: 'fund', amount: 150_000n * UNIT });
  for (const [who, owed] of [[ana, 50_000n], [bala, 30_000n], [chitra, 15_000n], [divya, 5_000n]] as const) await b.act(who, 1, { type: 'confirm', amount: owed * UNIT });
  await b.skipTime(1);
  await b.skipTime(1);
  await b.act(ana, 1, { type: 'close' });
  assert.equal(canReturnRemainder(await b.load(1, null)), false, 'not before creditors are paid');
  await b.act(ana, 1, { type: 'pay' });
  assert.equal(canReturnRemainder(await b.load(1, null)), true);
  await b.act(ana, 1, { type: 'remainder' });
  const p = await b.load(1, founder);
  assert.equal(canReturnRemainder(p), false);
  assert.deepEqual(p.claims.map((c) => c.paid), [50_000n, 30_000n, 15_000n, 5_000n].map((x) => x * UNIT));
});

test('a rejected claim goes to the others', async () => {
  const b = new PracticeBackend();
  await b.act(founder, 1, { type: 'fund', amount: 40_000n * UNIT });
  for (const [who, owed] of [[ana, 50_000n], [bala, 30_000n], [chitra, 15_000n], [divya, 5_000n]] as const) await b.act(who, 1, { type: 'confirm', amount: owed * UNIT });
  await b.act(ana, 1, { type: 'object', index: 3, reason: 'Unknown' });
  await b.act(bala, 1, { type: 'object', index: 3, reason: 'Unknown' });
  await b.skipTime(1);
  await b.skipTime(1);
  await b.act(ana, 1, { type: 'close' });
  await b.act(ana, 1, { type: 'pay' });
  await b.act(arbiter, 1, { type: 'resolve', index: 3, decision: Decision.Reject });
  await b.act(ana, 1, { type: 'share' });
  const paid = (await b.load(1, founder)).claims.map((c) => c.paid!);
  assert.equal(paid[3], 0n);
  assert.ok(paid[0] > 20_000n * UNIT);
  assert.ok(paid.reduce((a, x) => a + x, 0n) <= 40_000n * UNIT);
});

test('the story shows the figures its text promises', async () => {
  const s = await buildStory();
  assert.equal(s.length, 6);
  assert.ok(s[0].views[0].pot.claims.every((c) => c.company === undefined), 'the public view is sealed');
  assert.equal(s[1].views[0].pot.potVisible, 40_000n * UNIT);
  const mismatch = s[2].views[0].pot.claims[2];
  assert.deepEqual([mismatch.company, mismatch.own], [15_000n * UNIT, 18_000n * UNIT]);
  assert.equal(pct(rate(s[3].views[0].pot)!), '38.83%');
  assert.deepEqual(s[3].views[0].pot.claims.map((c) => c.held), [false, false, true, false]);
  assert.equal(s[4].views[0].pot.heldOpen, 0);
  assert.equal(s[4].views[0].pot.claims[0].company, undefined, 'the arbiter cannot read an undisputed claim');
  assert.equal(money(s[5].views[4].pot.claims[2].paid!), '6,990.29');
});

test('skipping early gives a warning until the pot is funded and someone confirms', async () => {
  const b = new PracticeBackend();
  assert.match(b.skipWarning(1)!.text, /empty.*Nobody/);
  assert.equal(b.skipWarning(1)!.fixer, founder);
  await b.act(founder, 1, { type: 'fund', amount: UNIT });
  assert.equal(b.skipWarning(1)!.fixer, ana);
  await b.act(ana, 1, { type: 'confirm', amount: 50_000n * UNIT });
  assert.equal(b.skipWarning(1), null);
});
