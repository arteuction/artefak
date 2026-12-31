import type { RecipientLine } from './recipient-line';
import type { SettlementResult } from './settlement-result';

export interface SaleArtist { id: bigint | number; name: string }

/**
 * Artist, fund and ops lines of an artwork sale, as Laravel SettleAuction builds them.
 * Like Laravel, the artist line has no Stripe account, so no transfer is created for it yet.
 */
export function saleRecipients(result: SettlementResult, artist: SaleArtist | null | undefined): RecipientLine[] {
  const none = { legalEntityId: null, userId: null, entityEik: null, stripeAccountId: null };
  return [
    { ...none, type: 'artist', legalEntityId: artist ? Number(artist.id) : null, userId: artist ? Number(artist.id) : null,
      entityName: artist?.name ?? 'Unknown Artist', entityRole: 'artist',
      amount: result.artist, weight: result.artistBps },
    { ...none, type: 'fund', entityName: 'ArtMetro Social Fund', entityRole: 'fund',
      amount: result.fund, weight: result.fundBps },
    { ...none, type: 'ops', entityName: 'ArteUction Operations', entityRole: 'ops',
      amount: result.ops, weight: result.opsBps },
  ];
}
