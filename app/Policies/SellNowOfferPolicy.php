<?php

declare(strict_types=1);

namespace App\Policies;

use App\Models\SellNowOffer;
use App\Models\User;

final class SellNowOfferPolicy
{
    private const STAFF = ['admin', 'operator'];

    /** Counter an offer — consignor (seller) or staff. */
    public function counter(User $user, SellNowOffer $offer): bool
    {
        $lot = $offer->artLot;

        return $lot->consignor_id === $user->id
            || in_array($user->role, self::STAFF, true);
    }

    /** Accept — the other side decides: the consignor on an offer, the buyer on a counter-offer. */
    public function accept(User $user, SellNowOffer $offer): bool
    {
        if (in_array($user->role, self::STAFF, true)) {
            return true;
        }

        return match ($offer->status) {
            'submitted' => $offer->artLot->consignor_id === $user->id,
            'countered' => $offer->buyer_id === $user->id,
            default     => $this->actOnOffer($user, $offer),
        };
    }

    /** Reject an offer — must be a party (buyer or consignor) or staff. */
    public function actOnOffer(User $user, SellNowOffer $offer): bool
    {
        $lot = $offer->artLot;
        $isParty = $offer->buyer_id === $user->id || $lot->consignor_id === $user->id;

        return $isParty || in_array($user->role, self::STAFF, true);
    }
}
