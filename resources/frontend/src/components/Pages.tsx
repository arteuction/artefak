import { Button } from '@/components/ui';

/** Previous and next, when there is more than one page. */
export default function Pages({ page, last, onChange }: { page: number; last: number; onChange: (page: number) => void }) {
    if (last <= 1 && page <= 1) return null;
    return (
        <nav aria-label="Pages" className="mt-6 flex items-center gap-3 text-sm">
            <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => onChange(Math.min(page - 1, last))}>Previous</Button>
            <span>{page} of {last}</span>
            <Button size="sm" variant="secondary" disabled={page >= last} onClick={() => onChange(page + 1)}>Next</Button>
        </nav>
    );
}
