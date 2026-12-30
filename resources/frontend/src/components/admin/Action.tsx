import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui';
import { errorMessage } from '@/lib/errors';

interface Props {
    label: string;
    /** What it is about, for people who only hear the button. */
    about: string;
    run: (note: string) => Promise<unknown>;
    /** Asked before it is done. */
    question?: string;
    /** The label of a text that has to be written first. */
    note?: string;
    disabled?: boolean;
}

/** A button that changes something. Afterwards every list of the admin pages is read again, also after a failure, because only the answer may have been lost. */
export default function Action({ label, about, run, question, note, disabled }: Props) {
    const queryClient = useQueryClient();
    const id = useId();
    const [asking, setAsking] = useState(false);
    const [text, setText] = useState('');
    const act = useMutation({
        networkMode: 'always',
        mutationFn: () => run(text.trim()),
        onSuccess: () => { setAsking(false); setText(''); },
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['admin'] }), // the button waits for the new list
    });
    const submit = (event: FormEvent) => { event.preventDefault(); act.mutate(); };
    const error = act.isError && (
        <p role="alert" className="mt-1 max-w-xs whitespace-normal text-xs text-red-600">
            {errorMessage(act.error, 'No answer from the server. Please look again before you repeat it.')}
        </p>
    );

    if (!asking) return (
        <div>
            <Button size="sm" variant="secondary" loading={act.isPending} disabled={disabled} aria-label={`${label}: ${about}`}
                onClick={() => { act.reset(); if (question || note) setAsking(true); else act.mutate(); }}>
                {label}
            </Button>
            {error}
        </div>
    );
    return (
        <form onSubmit={submit} aria-label={`${label}: ${about}`} className="w-64 space-y-2 whitespace-normal rounded-[var(--radius-sm)] border border-[var(--color-border)] p-3 text-left">
            {question && <p className="text-sm">{question}</p>}
            {note && (
                <div>
                    <label htmlFor={id} className="mb-1 block text-xs font-medium">{note}</label>
                    <textarea id={id} required autoFocus rows={3} maxLength={2000} value={text} onChange={(event) => setText(event.target.value)}
                        className="w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-sm" />
                </div>
            )}
            <div className="flex gap-2">
                <Button size="sm" type="submit" loading={act.isPending} disabled={!!note && text.trim() === ''}>{label}</Button>
                <Button size="sm" type="button" variant="ghost" disabled={act.isPending} onClick={() => setAsking(false)}>Cancel</Button>
            </div>
            {error}
        </form>
    );
}
