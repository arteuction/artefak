export interface BidRules { startingBidCents: bigint | null; itemIncrementCents: bigint | null; rulesetIncrementCents: bigint | null }

/** The lowest bid that is accepted now. `best` is the highest accepted bid, or null when there is none. */
export function nextBidCents(best: bigint | null, rules: BidRules): bigint {
  if (best === null) return rules.startingBidCents || 1n; // a bid is at least one cent
  return best + (rules.itemIncrementCents ?? rules.rulesetIncrementCents ?? 1000n);
}
