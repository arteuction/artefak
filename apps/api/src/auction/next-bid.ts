export interface BidRules { startingBidCents: bigint | null; itemIncrementCents: bigint | null; rulesetIncrementCents: bigint | null }

/** The lowest bid that is accepted now. `best` is the highest accepted bid, or null when there is none. */
export function nextBidCents(best: bigint | null, rules: BidRules): bigint {
  if (best === null) return rules.startingBidCents || 1n; // a bid is at least one cent
  return best + (rules.itemIncrementCents ?? rules.rulesetIncrementCents ?? 1000n);
}

/**
 * Whether bidders may, or must, give a maximum up to which the API bids for them.
 * An admin turns it on in the ruleset of the auction. It needs a rule for equal maximums that a program can apply.
 */
export type AutomaticBidding = 'disabled' | 'enabled' | 'required';
export function automaticBidding(ruleset: { proxy_bid_enabled: unknown; max_bid_policy: string | null; tie_policy: string | null } | null): AutomaticBidding {
  if (!ruleset?.proxy_bid_enabled || ruleset.tie_policy === 'admin_decides') return 'disabled';
  return ruleset.max_bid_policy === 'enabled' || ruleset.max_bid_policy === 'required' ? ruleset.max_bid_policy : 'disabled';
}
