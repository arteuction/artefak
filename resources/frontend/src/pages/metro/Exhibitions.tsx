import { day } from '@/lib/format';

export type Exhibition = { id: number; title: string; starts_at: string; ends_at: string; description?: string | null };

export default function Exhibitions({ list }: { list: Exhibition[] }) {
    return (
        <ul className="space-y-3 text-sm">
            {list.map((exhibition) => (
                <li key={exhibition.id}>
                    <p className="font-medium">{exhibition.title}</p>
                    <p className="text-[var(--color-text-muted)]">{day(exhibition.starts_at)} to {day(exhibition.ends_at)}</p>
                    {exhibition.description && <p className="mt-1 whitespace-pre-line break-words">{exhibition.description}</p>}
                </li>
            ))}
        </ul>
    );
}
