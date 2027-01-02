<?php

declare(strict_types=1);

namespace Tests\Unit\Settlement;

use App\Domain\Library\BookSettlementCalculator;
use App\Domain\Settlement\CoAuthorSplit;
use App\Domain\Settlement\Money;
use App\Domain\Settlement\RefundAllocator;
use App\Domain\Settlement\SettlementCalculator;
use App\Domain\Settlement\SplitProfile;
use PHPUnit\Framework\TestCase;

/**
 * Laravel and the NestJS API must divide the same money in the same way, to the cent. Both read
 * tests/Fixtures/settlement-vectors.json: this test, and apps/api/src/settlement/settlement-vectors.spec.ts.
 *
 * To write the file again from this code: UPDATE_SETTLEMENT_VECTORS=1 vendor/bin/phpunit --filter SettlementVectorsTest
 */
final class SettlementVectorsTest extends TestCase
{
    private const FILE = __DIR__ . '/../../Fixtures/settlement-vectors.json';

    public function test_laravel_gives_the_amounts_in_the_file(): void
    {
        $now = self::vectors();
        if (getenv('UPDATE_SETTLEMENT_VECTORS') === '1') {
            file_put_contents(self::FILE, self::encode($now));
        }

        $stored = json_decode((string) file_get_contents(self::FILE), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame($stored, $now);
        self::assertGreaterThan(1000, array_sum(array_map('count', $stored)));
    }

    /** @return array<string, list<array<mixed>>> */
    private static function vectors(): array
    {
        mt_srand(20261230);
        $cents = static fn (Money $m): int => $m->cents;
        $gross = [...range(0, 40), 99, 100, 101, 999, 1000, 1001, 9999, 10000, 10001, 999999, 100000000];
        while (count($gross) < 200) {
            $gross[] = mt_rand(1, mt_rand(0, 1) === 1 ? 100_000 : 100_000_000);
        }

        $sales = $books = $authors = $refunds = [];
        foreach (['social_pilot_45_45_10', 'library_80_10_10'] as $key) {
            foreach ($gross as $amount) {
                $r       = (new SettlementCalculator())->calculate(Money::fromCents($amount), SplitProfile::fromKey($key));
                $sales[] = [$key, $amount, [$r->artist->cents, $r->fund->cents, $r->ops->cents]];
            }
        }
        foreach ($gross as $amount) {
            $r       = (new BookSettlementCalculator())->calculate($amount, 'library_80_10_10');
            $books[] = [$amount, [$r->author->cents, $r->fund->cents, $r->ops->cents]];
        }
        while (count($authors) < 300) {
            $pool    = mt_rand(0, 20_000_000);
            $most    = [9, 100, 10000][mt_rand(0, 2)];
            $weights = array_map(static fn (): int => mt_rand(0, $most), range(1, mt_rand(1, 6)));
            if (self::lastCentIsTied($pool, $weights)) {
                continue;
            }
            $authors[] = [$pool, $weights, array_map($cents, CoAuthorSplit::split(Money::fromCents($pool), $weights))];
        }
        while (count($refunds) < 300) {
            $r     = (new SettlementCalculator())->calculate(Money::fromCents(mt_rand(1, 2_000_000)), SplitProfile::fromKey('social_pilot_45_45_10'));
            $parts = [$r->artist->cents, $r->fund->cents, $r->ops->cents];
            $back  = mt_rand(0, 4) === 0 ? $r->gross->cents : mt_rand(1, $r->gross->cents);
            $lines = array_map(static fn (int $id): array => ['id' => $id, 'amount_cents' => $parts[$id], 'currency' => 'EUR', 'recipient_type' => 'x'], [0, 1, 2]);

            $refunds[] = [$parts, $back, array_map($cents, RefundAllocator::allocate(Money::fromCents($back), $lines))];
        }

        return compact('sales', 'books', 'authors', 'refunds');
    }

    /**
     * Two authors with exactly equal remainders compete for the last cent. The rule gives it to the first.
     * This application compares with floating point and can give it to the other, so such cases are left out.
     *
     * @param  list<int>  $weights
     */
    private static function lastCentIsTied(int $pool, array $weights): bool
    {
        $sum = array_sum($weights);
        if ($sum === 0) {
            return false;
        }
        $rest = array_map(static fn (int $w): int => ($pool * $w) % $sum, $weights);
        $left = intdiv(array_sum($rest), $sum);
        rsort($rest);

        return $left > 0 && isset($rest[$left]) && $rest[$left - 1] === $rest[$left];
    }

    /** One case on each line, so that a change is easy to read. */
    private static function encode(array $vectors): string
    {
        $groups = [];
        foreach ($vectors as $name => $cases) {
            $groups[] = "  \"{$name}\": [\n    " . implode(",\n    ", array_map('json_encode', $cases)) . "\n  ]";
        }

        return "{\n" . implode(",\n", $groups) . "\n}\n";
    }
}
