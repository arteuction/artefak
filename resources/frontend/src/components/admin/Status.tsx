import { Badge } from '@/components/ui';
import { words } from '@/lib/format';

const WAITING = ['pending', 'open', 'under_review', 'investigating', 'processing', 'in_auction', 'reversal_pending'];
const BAD = ['failed', 'manual_intervention', 'rejected', 'terminated'];
const GOOD = ['verified', 'resolved', 'dispatched', 'active', 'live', 'listed', 'sold', 'completed', 'succeeded', 'transferred', 'paid'];

export default function Status({ value }: { value: string }) {
    const variant = WAITING.includes(value) ? 'auction' : BAD.includes(value) ? 'live' : GOOD.includes(value) ? 'sold' : 'default';
    return <Badge variant={variant} className="whitespace-nowrap">{words(value)}</Badge>;
}
