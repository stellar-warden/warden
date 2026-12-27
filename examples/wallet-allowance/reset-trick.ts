/**
 * The reset trick: a limit that starts again at fixed times can be spent twice, once just before the reset and
 * once just after. This tries it against a rolling limit, on whatever chain the caller plugs in.
 *
 * "The reset" is where a fixed-time limit of the same length would start again: every ledger number that
 * divides evenly by the period. The wallet-allowance contract has no such moment; it counts back from now.
 */
export interface TrickChain {
  latestLedger(): Promise<number>;
  /** Try to pay the whole limit in one payment. */
  pay(): Promise<{ paid: true; ledger: number; hash: string } | { paid: false; code: number; hash?: string }>;
  sleep(ms: number): Promise<void>;
}

export interface TrickResult {
  reset: number;
  before: { ledger: number; hash: string };
  after: { ledger: number; code: number; hash?: string };
}

/** Pay this many ledgers ahead of the reset: enough for the payment to land before it. */
const LEAD = 5;

export async function resetTrick(chain: TrickChain, period: number, say: (message: string) => void = () => {}): Promise<TrickResult> {
  const until = async (ledger: number) => {
    for (let now = await chain.latestLedger(); now < ledger; now = await chain.latestLedger()) await chain.sleep(2000);
  };
  const reset = Math.ceil(((await chain.latestLedger()) + LEAD) / period) * period;

  say("Waiting for the last moment before a reset");
  await until(reset - LEAD);
  say("Spending the whole limit");
  const first = await chain.pay();
  if (!first.paid) throw new Error(`the first payment was refused (${first.code}); start from fresh rules`);
  if (first.ledger >= reset) throw new Error("the first payment landed too late to show the trick; try again");

  say("Waiting for the reset to pass");
  await until(reset);
  const now = await chain.latestLedger();
  if (now >= first.ledger + period) throw new Error("the network was too slow to show the trick; try again");
  say("Trying to spend it all again");
  const second = await chain.pay();
  if (second.paid) throw new Error("the limit was spent twice around a reset");
  return { reset, before: { ledger: first.ledger, hash: first.hash }, after: { ledger: now, code: second.code, hash: second.hash } };
}
