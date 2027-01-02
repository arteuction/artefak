import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';

/** What somebody can report. The staff reads it, and answers under "My reports". */
const KINDS = {
    buyer: [
        ['condition_mismatch', 'The work is not as it was described'], ['damage_after_delivery', 'The work arrived damaged'],
        ['payment_dispute', 'Something is wrong with the payment'], ['other', 'Something else'],
    ],
    seller: [['payment_dispute', 'Something is wrong with the payment'], ['other', 'Something else']],
} as const;

interface Props {
    title: string;
    as: keyof typeof KINDS;
    about: { auction_item_id: number } | { sell_now_offer_id: number } | { art_lot_id: number };
}

export default function ReportProblem({ title, as, about }: Props) {
    const id = useId();
    const queryClient = useQueryClient();
    const [open, setOpen] = useState(false);
    const form = useRef<HTMLFormElement>(null);
    const answer = useRef<HTMLParagraphElement>(null);
    const report = useMutation({
        networkMode: 'always',
        mutationFn: (body: object) => api.post('/disputes', body),
        onSuccess: () => { setOpen(false); void queryClient.invalidateQueries({ queryKey: ['my-reports'] }); },
    });
    useEffect(() => { if (open) form.current?.querySelector('select')?.focus(); }, [open]);
    useEffect(() => { if (report.isSuccess) answer.current?.focus(); }, [report.isSuccess]);

    if (report.isSuccess) return <p ref={answer} tabIndex={-1} role="status" className="mt-3 text-sm focus:outline-none">Thank you. We look at it and write to you. <Link to="/reports" className="underline underline-offset-2">My reports</Link></p>;
    if (!open) return <button type="button" aria-label={`Report a problem: ${title}`} className="mt-3 text-xs underline" onClick={() => setOpen(true)}>Report a problem</button>;
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        if (!report.isPending) report.mutate({ ...about, type: values.get('type'), description: String(values.get('description')).trim() });
    };
    return (
        <form ref={form} onSubmit={submit} aria-label={`Report a problem: ${title}`} className="mt-3 space-y-3 rounded-[var(--radius-sm)] border border-[var(--color-border)] p-3">
            <div>
                <label htmlFor={`${id}type`} className="mb-1 block text-sm font-medium">What is wrong?</label>
                <select id={`${id}type`} name="type" required defaultValue="" className={FIELD}>
                    <option value="" disabled>Choose</option>
                    {KINDS[as].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
            </div>
            <div>
                <label htmlFor={`${id}text`} className="mb-1 block text-sm font-medium">What happened?</label>
                <textarea id={`${id}text`} name="description" required maxLength={5000} rows={4} className={FIELD} />
            </div>
            <div className="flex gap-2">
                <Button type="submit" size="sm" loading={report.isPending}>Send</Button>
                <Button type="button" size="sm" variant="ghost" disabled={report.isPending} onClick={() => { report.reset(); setOpen(false); }}>Cancel</Button>
            </div>
            {report.isError && <p role="alert" className="text-xs text-red-600">{errorMessage(report.error, 'No answer from the server. Look under "My reports" before you send it again.')}</p>}
        </form>
    );
}
