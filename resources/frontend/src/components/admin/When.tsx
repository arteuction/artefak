import { time } from '@/lib/format';

export default function When({ at }: { at: string | null }) {
    return at && <time dateTime={at} className="whitespace-nowrap">{time(at)}</time>;
}
