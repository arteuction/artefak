<?php

declare(strict_types=1);

namespace App\Domain\SellNow;

use App\Domain\Settlement\CreateSettlement;
use App\Domain\Settlement\Money;
use App\Domain\Settlement\RecipientLine;
use App\Domain\Settlement\SettlementCalculator;
use App\Domain\Settlement\SplitProfile;
use App\Models\SellNowOffer;
use Illuminate\Support\Facades\DB;

/**
 * Creates the settlement for a paid sell-now offer.
 *
 * Delegates to CreateSettlement, so a sell-now sale gets the same rows as an
 * auction sale: one settlement_line and one ledger credit per recipient
 * (artist, fund, ops). The credits add up to gross, and ProcessRefund has
 * lines to allocate a refund to.
 *
 * Idempotent on stripe_payment_intent_id.
 *
 * Uses the 'social_pilot_45_45_10' split profile (artist 45 / fund 45 / ops 10).
 */
final class CreateSellNowSettlement
{
    public function __construct(
        private readonly SettlementCalculator $calculator,
        private readonly CreateSettlement     $createSettlement,
    ) {}

    public function execute(SellNowOffer $offer, string $stripeEventId): int
    {
        if (! $offer->stripe_payment_intent_id) {
            return 0; // no PI yet — nothing to settle
        }

        $gross  = Money::fromCents((int) $offer->agreed_price_cents, $offer->currency);
        $result = $this->calculator->calculate($gross, SplitProfile::fromKey('social_pilot_45_45_10'));
        $artist = $offer->artLot?->artwork?->artist;

        $recipients = [
            new RecipientLine(
                type:          'artist',
                amount:        $result->artist,
                legalEntityId: $artist?->id,
                entityName:    $artist?->name ?? 'Unknown Artist',
                entityRole:    'artist',
                weight:        $result->artistBps,
            ),
            new RecipientLine(
                type:       'fund',
                amount:     $result->fund,
                entityName: 'ArtMetro Social Fund',
                entityRole: 'fund',
                weight:     $result->fundBps,
            ),
            new RecipientLine(
                type:       'ops',
                amount:     $result->ops,
                entityName: 'ArteUction Operations',
                entityRole: 'ops',
                weight:     $result->opsBps,
            ),
        ];

        return DB::transaction(function () use ($offer, $stripeEventId, $result, $recipients): int {
            $settlementId = $this->createSettlement->execute(
                result:        $result,
                paymentIntent: $offer->stripe_payment_intent_id,
                stripeEvent:   $stripeEventId,
                recipients:    $recipients,
            );

            // The checkout session is already paid, so there is no later event to wait for.
            DB::table('settlements')
                ->where('id', $settlementId)
                ->where('status', 'pending')
                ->update(['status' => 'completed', 'updated_at' => now()]);

            return $settlementId;
        });
    }
}
