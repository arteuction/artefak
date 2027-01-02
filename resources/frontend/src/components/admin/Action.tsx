import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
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
    /** The lists that are read again afterwards: the start of their query key. */
    reads?: string;
}

/**
 * A button that changes something. Afterwards the lists are read again. After a refusal
 * it is not: the row could be gone from the new list, and with it the reason and the text that was written.
 */
export default function Action(props: Props) {
    // A new list can put another step in the same place. An open question must not turn into the question of that step.
    return <OneAction key={`${props.label}: ${props.about}`} {...props} />;
}

function OneAction({ label, about, run, question, note, disabled, reads = 'admin' }: Props) {
    const queryClient = useQueryClient();
    const id = useId();
    const [asking, setAsking] = useState(false);
    const [text, setText] = useState('');
    const button = useRef<HTMLDivElement>(null);
    const form = useRef<HTMLFormElement>(null);
    const canceled = useRef(false);
    const readAgain = () => queryClient.invalidateQueries({ queryKey: [reads] });
    const act = useMutation({
        networkMode: 'always',
        mutationFn: () => run(text.trim()),
        onSuccess: async () => { await readAgain(); setAsking(false); setText(''); }, // the button waits for the new list
    });

    // Whoever uses the keyboard or a screen reader follows: to the question, and after Cancel back to the button.
    useEffect(() => {
        if (asking) (form.current?.querySelector('textarea') ?? form.current)?.focus();
        else if (canceled.current) button.current?.querySelector('button')?.focus();
        canceled.current = false;
    }, [asking]);

    const error = act.isError && (
        <div className="mt-1 max-w-xs whitespace-normal text-xs">
            <p role="alert" className="text-red-600">{errorMessage(act.error, 'No answer from the server. Please look again before you repeat it.')}</p>
            <button type="button" className="mt-1 underline underline-offset-2" onClick={() => { act.reset(); setAsking(false); void readAgain(); }}>Show how it is now</button>
        </div>
    );

    if (!asking) return (
        <div ref={button}>
            <Button size="sm" variant="secondary" loading={act.isPending} disabled={disabled} aria-label={`${label}: ${about}`}
                onClick={() => { act.reset(); if (question || note) setAsking(true); else act.mutate(); }}>
                {label}
            </Button>
            {error}
        </div>
    );
    return (
        <form ref={form} tabIndex={-1} aria-label={`${label}: ${about}`} aria-describedby={question && `${id}question`}
            onSubmit={(event: FormEvent) => { event.preventDefault(); act.mutate(); }}
            className="w-64 space-y-2 whitespace-normal rounded-[var(--radius-sm)] border border-[var(--color-border)] p-3 text-left focus:outline-none">
            {question && <p id={`${id}question`} className="text-sm">{question}</p>}
            {note && (
                <div>
                    <label htmlFor={id} className="mb-1 block text-xs font-medium">{note}</label>
                    <textarea id={id} required rows={3} maxLength={2000} value={text} onChange={(event) => setText(event.target.value)}
                        className="w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-sm" />
                </div>
            )}
            <div className="flex gap-2">
                <Button size="sm" type="submit" loading={act.isPending} disabled={disabled || (!!note && text.trim() === '')} aria-describedby={question && `${id}question`}>{label}</Button>
                <Button size="sm" type="button" variant="ghost" disabled={act.isPending} onClick={() => { act.reset(); canceled.current = true; setAsking(false); }}>Cancel</Button>
            </div>
            {error}
        </form>
    );
}
