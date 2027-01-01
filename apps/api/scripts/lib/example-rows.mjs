/** One row of the database for every {parameter} of a route, so that a script can ask for something that is there. */

const PUBLIC_LOT = `('catalogued', 'scheduled', 'active', 'sold')`;
/** The newest row of a table for each parameter. With its id, unless the applications want the slug. */
const EXAMPLES = {
  artwork: `SELECT slug FROM artworks WHERE status = 'listed' AND deleted_at IS NULL ORDER BY id DESC`,
  artLot: `SELECT id FROM art_lots WHERE status IN ${PUBLIC_LOT} ORDER BY id DESC`,
  auction: `SELECT auction_id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.status <> 'draft' ORDER BY i.id DESC`,
  item: `SELECT i.id FROM auction_items i JOIN auctions a ON a.id = i.auction_id WHERE a.status <> 'draft' ORDER BY i.id DESC`,
  book: `SELECT id FROM books WHERE status = 'published' ORDER BY id DESC`, category: 'SELECT id FROM book_categories ORDER BY id DESC',
  gallery: 'SELECT id FROM galleries ORDER BY id DESC', venue: 'SELECT id FROM venues ORDER BY id DESC', exhibition: 'SELECT id FROM exhibitions ORDER BY id DESC',
  'artists/{slug}': `SELECT slug FROM artist_profiles WHERE status = 'approved' AND deleted_at IS NULL ORDER BY id DESC`,
  'books/{slug}': `SELECT slug FROM books WHERE status = 'published' AND deleted_at IS NULL ORDER BY id DESC`, artist: `SELECT slug FROM artist_profiles WHERE status = 'approved' AND deleted_at IS NULL ORDER BY id DESC`,
  qrToken: 'SELECT qr_token FROM artmetro_artifacts ORDER BY id DESC', route: 'SELECT slug FROM artmetro_routes ORDER BY id DESC', 'audit-log/{id}': 'SELECT id FROM admin_audit_log ORDER BY id DESC',
  'sell-now-offers/{id}': 'SELECT id FROM sell_now_offers ORDER BY id DESC', 'reconciliation-runs/{id}': 'SELECT id FROM reconciliation_runs ORDER BY id DESC', 'reconciliation-mismatches/{id}': 'SELECT id FROM reconciliation_mismatches ORDER BY id DESC',
  claim: 'SELECT id FROM artwork_sdg_claims ORDER BY id DESC', application: 'SELECT id FROM artist_applications ORDER BY id DESC', user: 'SELECT id FROM users ORDER BY id DESC',
  adminAuditLog: 'SELECT id FROM admin_audit_log ORDER BY id DESC', collection: 'SELECT id FROM collections ORDER BY id DESC', consignment: 'SELECT id FROM consignments ORDER BY id DESC',
  dispute: 'SELECT id FROM disputes ORDER BY id DESC', donation: 'SELECT id FROM donations ORDER BY id DESC', donationRecipient: 'SELECT id FROM donation_recipients ORDER BY id DESC',
  evidence: 'SELECT id FROM evidence ORDER BY id DESC', impactEvent: 'SELECT id FROM impact_events ORDER BY id DESC', impactProject: 'SELECT id FROM impact_projects ORDER BY id DESC',
  institution: 'SELECT slug FROM institutions WHERE deleted_at IS NULL ORDER BY id DESC', ownershipTransfer: 'SELECT id FROM ownership_transfers ORDER BY id DESC', reserve: 'SELECT id FROM reserves ORDER BY id DESC',
  ruleset: 'SELECT id FROM auction_rulesets ORDER BY id DESC', reconciliationRun: 'SELECT id FROM reconciliation_runs ORDER BY id DESC', reconciliationMismatch: 'SELECT id FROM reconciliation_mismatches ORDER BY id DESC',
  'settlements/{id}': 'SELECT id FROM settlements ORDER BY id DESC', 'connected-payouts/{id}': 'SELECT id FROM connected_account_payouts ORDER BY id DESC', 'transfer-outbox/{id}': 'SELECT id FROM transfer_outbox ORDER BY id DESC',
};

/**
 * `one` gives the first row of a question, or nothing.
 * The answer is a function: the address with real rows in it, or null when the database has no example.
 */
export function exampleRows(one) {
  const found = new Map();
  const example = async (uri, parameter) => {
    if (parameter === 'year') return new Date().getFullYear();
    const key = Object.keys(EXAMPLES).find((k) => (k.includes('/') ? uri.includes(k) : k === parameter));
    if (!key) return undefined;
    if (!found.has(key)) {
      const row = await one(`${EXAMPLES[key]} LIMIT 1`).catch(() => undefined); // a table that does not exist has no example
      found.set(key, row && Object.values(row)[0]);
    }
    return found.get(key);
  };
  return async (uri) => {
    let path = uri;
    for (const [whole, parameter] of uri.matchAll(/\{(\w+)\??\}/g)) {
      const value = await example(uri, parameter);
      if (value === undefined || value === null) return null;
      path = path.replace(whole, encodeURIComponent(String(value)));
    }
    return path.startsWith('/') ? path : `/${path}`;
  };
}
