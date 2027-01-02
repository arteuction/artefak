import { useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';

/** A refusal that this page has found out itself, with the text to show. */
export class Refusal extends Error {}

/** The reason of the page or of the server. */
export const reason = (error: unknown, fallback = 'No answer from the server. Please look again before you repeat it.') =>
    (error instanceof Refusal ? error.message : errorMessage(error, fallback));

/** People are named by their e-mail address, because several can have the same name. */
export async function personWith(email: string): Promise<number> {
    const { data } = await api.get<{ data: { id: number; email: string }[] }>('/admin/users', { params: { email, per_page: 100 } });
    const found = data.data.find((user) => user.email.toLowerCase() === email.toLowerCase());
    if (!found) throw new Refusal(`Nobody is registered with ${email}.`);
    return found.id;
}

export const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';

interface Props {
    /** What the form does, for people who only hear it. */
    name: string;
    button: string;
    fields: ({ name: string; label: string } & InputHTMLAttributes<HTMLInputElement>)[];
    run: (values: Record<string, string>) => Promise<unknown>;
    children?: ReactNode;
}

/** A few fields in a row and one button. Afterwards they are empty again and the page is read again. */
export default function SmallForm({ name, button, fields, run, children }: Props) {
    const queryClient = useQueryClient();
    const [round, setRound] = useState(0);
    const save = useMutation({
        networkMode: 'always',
        mutationFn: run,
        onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['admin'] }); setRound((n) => n + 1); },
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        save.mutate(Object.fromEntries([...new FormData(event.currentTarget)].map(([key, value]) => [key, String(value).trim()])));
    };
    return (
        <form key={round} onSubmit={submit} aria-label={name}>
            <div className="flex flex-wrap items-end gap-3">
                {fields.map(({ label, ...field }) => (
                    <label key={field.name} className="text-xs text-[var(--color-text-muted)]"><span className="mb-1 block">{label}</span><input {...field} className={FIELD} /></label>
                ))}
                {children}
                <Button size="sm" type="submit" loading={save.isPending}>{button}</Button>
            </div>
            {save.isError && <p role="alert" className="mt-2 text-sm text-red-600">{reason(save.error)}</p>}
        </form>
    );
}
