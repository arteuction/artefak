<?php

declare(strict_types=1);

namespace Tests\Feature\SellNow;

use App\Application\Settlement\ProcessRefund;
use App\Jobs\HandleStripeWebhook;
use App\Models\ArtLot;
use App\Models\Artwork;
use App\Models\SellNowOffer;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * checkout.session.completed for a sell-now offer, end to end on the real schema.
 *
 * ledger_entries.idempotency_key is NOT NULL without a default, so these inserts
 * can only be verified against the database.
 */
final class SellNowSettlementTest extends TestCase
{
    use RefreshDatabase;

    private User $artist;
    private SellNowOffer $offer;

    protected function setUp(): void
    {
        parent::setUp();

        $this->artist = User::factory()->create(['role' => 'artist']);
        $buyer        = User::factory()->create(['role' => 'buyer']);

        $artwork = Artwork::create([
            'user_id' => $this->artist->id,
            'title'   => 'Sell Now Artwork',
            'slug'    => 'sell-now-artwork-' . uniqid(),
            'status'  => 'listed',
        ]);
        $lot = ArtLot::create([
            'artwork_id'          => $artwork->id,
            'consignor_id'        => $this->artist->id,
            'sale_mode'           => 'sell_now',
            'status'              => 'active',
            'buy_now_price_cents' => 33333,
            'currency'            => 'EUR',
        ]);
        $this->offer = SellNowOffer::create([
            'art_lot_id'          => $lot->id,
            'buyer_id'            => $buyer->id,
            'offered_price_cents' => 33333,
            'agreed_price_cents'  => 33333,
            'currency'            => 'EUR',
            'status'              => 'accepted',
        ]);
        $this->offer->forceFill(['stripe_checkout_session_id' => 'cs_sn'])->save();
    }

    public function test_paid_checkout_creates_settlement_with_balanced_ledger(): void
    {
        $eventId = $this->deliverCheckout('evt_sn_1');

        $this->assertSame('processed', DB::table('webhook_events')->find($eventId)->status);
        $this->assertSame('paid', $this->offer->fresh()->status);

        $settlement = DB::table('settlements')->where('stripe_payment_intent_id', 'pi_sn')->sole();
        $this->assertSame('completed', $settlement->status);
        $this->assertSame(33333, (int) $settlement->gross_cents);

        $lines = DB::table('settlement_lines')->where('settlement_id', $settlement->id)
            ->pluck('amount_cents', 'recipient_type')->map(fn ($c) => (int) $c)->all();
        $this->assertEqualsCanonicalizing(['artist' => 14999, 'fund' => 14999, 'ops' => 3335], $lines);

        $credits = DB::table('ledger_entries')->where('settlement_id', $settlement->id)->where('type', 'credit');
        $this->assertSame(3, $credits->count());
        $this->assertSame(33333, (int) $credits->sum('amount_cents'));
        $this->assertSame($this->artist->id, (int) DB::table('settlement_lines')
            ->where('settlement_id', $settlement->id)->where('recipient_type', 'artist')->value('legal_entity_id'));
    }

    public function test_second_event_for_the_same_sale_does_not_settle_twice(): void
    {
        $this->deliverCheckout('evt_sn_1');
        $this->deliverCheckout('evt_sn_2');

        $this->assertSame(1, DB::table('settlements')->count());
        $this->assertSame(3, DB::table('ledger_entries')->count());
    }

    public function test_paid_offer_without_settlement_is_settled_on_the_next_event(): void
    {
        $this->offer->forceFill(['status' => 'paid', 'stripe_payment_intent_id' => 'pi_sn'])->save();

        $this->deliverCheckout('evt_sn_1');

        $this->assertSame(1, DB::table('settlements')->where('stripe_payment_intent_id', 'pi_sn')->count());
    }

    public function test_failed_settlement_leaves_the_offer_unpaid(): void
    {
        // The calculator accepts EUR only, so this makes settlement creation throw.
        $this->offer->forceFill(['currency' => 'USD'])->save();

        try {
            $this->deliverCheckout('evt_sn_1');
            $this->fail('Expected the settlement to fail.');
        } catch (\PHPUnit\Framework\AssertionFailedError $e) {
            throw $e;
        } catch (\Throwable) {
            // expected: the queue retries the job
        }

        $this->assertSame('accepted', $this->offer->fresh()->status);
        $this->assertSame(0, DB::table('settlements')->count());
        $this->assertSame('received', DB::table('webhook_events')->value('status'));
    }

    public function test_settled_offer_can_be_fully_refunded(): void
    {
        $this->deliverCheckout('evt_sn_1');

        $this->app->make(ProcessRefund::class)->execute(
            stripeRefundId:  're_sn',
            paymentIntentId: 'pi_sn',
            amountCents:     33333,
        );

        $this->assertSame('refunded', DB::table('settlements')->value('status'));
        $this->assertSame(33333, (int) DB::table('ledger_entries')->where('type', 'debit')->sum('amount_cents'));
    }

    private function deliverCheckout(string $stripeEventId): int
    {
        $id = (int) DB::table('webhook_events')->insertGetId([
            'stripe_event_id' => $stripeEventId,
            'type'            => 'checkout.session.completed',
            'payload'         => json_encode([
                'id'   => $stripeEventId,
                'type' => 'checkout.session.completed',
                'data' => ['object' => [
                    'id'             => 'cs_sn',
                    'payment_intent' => 'pi_sn',
                    'metadata'       => ['sell_now_offer_id' => (string) $this->offer->id],
                ]],
            ]),
            'status'     => 'received',
            'created_at' => now(),
            'updated_at' => now(),
        ]);

        $this->app->call([new HandleStripeWebhook($id), 'handle']);

        return $id;
    }
}
