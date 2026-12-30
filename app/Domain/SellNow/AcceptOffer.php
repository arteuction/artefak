<?php

declare(strict_types=1);

namespace App\Domain\SellNow;

use App\Domain\Asset\CloseArtLot;
use App\Domain\Outbox\AppendDomainEvent;
use App\Models\ArtLot;
use App\Models\SellNowOffer;
use Illuminate\Support\Facades\DB;
use InvalidArgumentException;

final class AcceptOffer
{
    public function execute(SellNowOffer $offer): SellNowOffer
    {
        return DB::transaction(function () use ($offer): SellNowOffer {
            // Lock the lot first, so that two offers on one lot cannot both be accepted.
            $artLot = ArtLot::lockForUpdate()->find($offer->art_lot_id);
            $locked = SellNowOffer::lockForUpdate()->findOrFail($offer->id);

            if ($locked->status === 'accepted') {
                return $locked; // idempotent
            }

            if (! in_array($locked->status, ['submitted', 'countered'], true)) {
                throw new InvalidArgumentException("Cannot accept offer in status: {$locked->status}.");
            }

            // The caller was authorized for the status it saw: a counter-offer needs the buyer's consent.
            if ($locked->status !== $offer->status) {
                throw new InvalidArgumentException('The offer has changed. Please reload it.');
            }

            if ($artLot !== null && $artLot->status !== 'active') {
                throw new InvalidArgumentException("ArtLot is no longer available (status: {$artLot->status}).");
            }

            $agreedPrice = $locked->status === 'countered'
                ? $locked->counter_price_cents
                : $locked->offered_price_cents;

            $locked->update([
                'agreed_price_cents' => $agreedPrice,
                'status'             => 'accepted',
            ]);

            if ($artLot) {
                (new AppendDomainEvent())->execute(
                    aggregate: $artLot,
                    eventType: 'offer.accepted',
                    payload: [
                        'offer_id'           => $locked->id,
                        'buyer_id'           => $locked->buyer_id,
                        'agreed_price_cents' => $agreedPrice,
                        'currency'           => $locked->currency,
                    ],
                    idempotencyKey: "offer.accepted:{$locked->id}",
                );

                (new CloseArtLot())->execute(
                    artLot:         $artLot,
                    outcome:        CloseArtLot::STATUS_SOLD,
                    soldPriceCents: $agreedPrice,
                    buyerId:        $locked->buyer_id,
                    idempotencyKey: "art_lot.sold.offer:{$artLot->id}:{$locked->id}",
                );
            }

            return $locked->fresh();
        });
    }
}
