// The guided example. It plays the real practice rules once and keeps a picture of the pot after
// each step, so Next and Back only change which picture is shown.
import { Decision, UNIT, type Addr, type Pot } from './model.ts';
import { PEOPLE, PracticeBackend } from './practice.ts';

export type View = { who: Addr | null; label: string; text: string; pot: Pot };
/** A step with several views lets the reader switch between people. */
export type Step = { title: string; text: string; views: View[] };

const [founder, ana, bala, chitra, divya, arbiter] = PEOPLE.map((p) => p.address);

export async function buildStory(): Promise<Step[]> {
  const b = new PracticeBackend();
  const view = async (who: Addr | null, text = ''): Promise<View> => ({
    who, text, label: PEOPLE.find((p) => p.address === who)?.label ?? 'The public', pot: await b.load(1, who),
  });
  const steps: Step[] = [];
  const add = async (title: string, text: string, who: Addr | null) => { steps.push({ title, text, views: [await view(who)] }); };

  await add('Kiln Studio is closing', 'It owes four people money and cannot pay them all. Anyone can see who is on the list. Every amount is sealed.', null);

  await b.act(founder, 1, { type: 'fund', amount: 40_000n * UNIT });
  await add('The founder puts in what is left', 'Kiln Studio owes 100,000 and has 40,000. The founder puts all of it in the pot. From here it can only leave as equal shares.', founder);

  for (const [who, amount] of [[ana, 50_000n], [bala, 30_000n], [chitra, 18_000n], [divya, 5_000n]] as const) await b.act(who, 1, { type: 'confirm', amount: amount * UNIT });
  await add('Chitra disagrees', 'Each creditor enters what they are owed. The company says it owes Chitra 15,000. Chitra says 18,000. The other three match.', chitra);

  await b.skipTime(1);
  await b.skipTime(1);
  await b.act(ana, 1, { type: 'close' });
  await b.act(ana, 1, { type: 'pay' });
  await add('Everyone gets 38.83%', 'The deadlines pass and the rate is fixed: 40,000 ÷ 103,000, counting Chitra’s higher figure to be safe. Ana, Bala and Divya are paid. Chitra’s share is set aside.', null);

  await b.act(arbiter, 1, { type: 'resolve', index: 2, decision: Decision.CreditorFigure });
  await add('The arbiter decides', 'The arbiter can read both of Chitra’s figures, and nobody else’s. They accept 18,000, so Chitra is paid at the same 38.83%.', arbiter);

  steps.push({
    title: 'Who can see what', text: 'Everyone can check that the rate was the same. Choose a person to see what they can read.',
    views: await Promise.all([
      view(null, 'The public sees the names, both totals and the rate. No single amount is shown.'),
      view(founder, 'The founder sees what the company owed and what each person was paid.'),
      view(ana, 'Ana sees only Ana’s own claim and payment.'),
      view(bala, 'Bala sees only Bala’s own claim and payment.'),
      view(chitra, 'Chitra sees only Chitra’s own two figures and payment.'),
      view(divya, 'Divya sees only Divya’s own claim and payment.'),
      view(arbiter, 'The arbiter sees only the disputed claim, not what anyone was paid.'),
    ]),
  });
  return steps;
}
