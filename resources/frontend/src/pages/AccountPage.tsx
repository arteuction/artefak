import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { changePassword, eraseAccount, logoutEverywhere, requestEmailChange, type AuthUser } from '@/lib/auth';
import { errorMessage } from '@/lib/errors';
import { saveFile } from '@/lib/save-file';
import { useDocTitle } from '@/lib/useDocTitle';

function Part({ title, text, children }: { title: string; text?: ReactNode; children: ReactNode }) {
    return (
        <section aria-label={title} className="border-t border-[var(--color-border)] py-6">
            <h2 className="mb-1 text-lg font-semibold">{title}</h2>
            {text && <p className="mb-4 text-sm text-[var(--color-text-muted)]">{text}</p>}
            {children}
        </section>
    );
}

function reason(error: unknown): string {
    const message = errorMessage(error, 'No answer from the server. Please try again.');
    return message.startsWith('ThrottlerException') ? 'Too many attempts. Please wait a minute.' : message; // the general limit has no words for people
}

/** A form that sends what was typed, says how it went and then is empty again. */
function Form({ button, done, run, children, danger = false }: {
    button: string; done?: string; run: (typed: (field: string) => string) => Promise<unknown>; children?: ReactNode; danger?: boolean;
}) {
    const form = useRef<HTMLFormElement>(null);
    const send = useMutation({
        networkMode: 'always',
        mutationFn: (data: FormData) => run((field) => String(data.get(field) ?? '')),
        onSuccess: () => form.current?.reset(),
    });
    const submit = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); send.mutate(new FormData(event.currentTarget)); };
    return (
        <form ref={form} onSubmit={submit} className="space-y-4">
            {children}
            {send.isError && <p role="alert" className="text-sm text-red-600">{reason(send.error)}</p>}
            {send.isSuccess && done && <p role="status" className="text-sm">{done}</p>}
            <Button type="submit" variant={danger ? 'danger' : 'secondary'} loading={send.isPending}>{button}</Button>
        </form>
    );
}

const Current = () => <Input id={useId()} label="Your current password" name="current" type="password" required autoComplete="current-password" />;

function Erase({ onErased }: { onErased: () => Promise<void> }) {
    const [asking, setAsking] = useState(false);
    const box = useRef<HTMLDivElement>(null);
    useEffect(() => { if (asking) box.current?.querySelector('input')?.focus(); }, [asking]);
    if (!asking) return <Button variant="secondary" onClick={() => setAsking(true)}>Delete my account…</Button>;
    return (
        <div ref={box} className="space-y-3">
            <p className="text-sm font-medium">This cannot be undone. Do you really want to delete your account?</p>
            <Form danger button="Delete my account for ever" run={async (typed) => { await eraseAccount(typed('current')); await onErased(); }}><Current /></Form>
            <Button variant="ghost" onClick={() => setAsking(false)}>Keep my account</Button>
        </div>
    );
}

type Role = { id: number; role: string; accepted_at: string | null; gallery: { id: number; name: string; slug: string; status: string } };

/** An owner can add anybody, so everybody can agree or leave. Most people have no gallery, and then there is nothing to read here. */
function Galleries({ user }: { user: AuthUser }) {
    const queryClient = useQueryClient();
    const key = ['my-galleries', user.id];
    const { data = [] } = useQuery({ queryKey: key, queryFn: async () => (await api.get<{ data: Role[] }>('/me/galleries')).data.data });
    const galleries = [...new Map(data.map(({ gallery }) => [gallery.id, gallery])).values()];
    if (galleries.length === 0) return null;
    const readAgain = () => queryClient.invalidateQueries({ queryKey: key });
    return (
        <Part title="Galleries" text="You work for these galleries. Their pages show your name after you have agreed.">
            <ul className="space-y-5">
                {galleries.map((gallery) => {
                    const roles = data.filter((row) => row.gallery.id === gallery.id);
                    return (
                        <li key={gallery.id} aria-label={gallery.name} className="space-y-3 text-sm">
                            <p><Link to={`/galleries/${gallery.slug}`} className="font-medium underline underline-offset-2">{gallery.name}</Link>, {roles.map(({ role }) => role).join(', ')}</p>
                            <div className="flex flex-wrap items-start gap-3">
                                {roles.some(({ accepted_at }) => !accepted_at) && <Form button={`Agree to work for ${gallery.name}`} run={async () => { await api.post(`/galleries/${gallery.id}/staff/accept`); await readAgain(); }} />}
                                <Leave gallery={gallery.name} run={async () => { await api.delete(`/galleries/${gallery.id}/staff/${user.id}`); await readAgain(); }} />
                            </div>
                        </li>
                    );
                })}
            </ul>
        </Part>
    );
}

function Leave({ gallery, run }: { gallery: string; run: () => Promise<void> }) {
    const [asking, setAsking] = useState(false);
    if (!asking) return <Button variant="ghost" onClick={() => setAsking(true)}>Leave {gallery}…</Button>;
    return (
        <div className="space-y-3">
            <p>You lose every role there. Only an owner of the gallery or our staff can give it back.</p>
            <Form danger button={`Leave ${gallery} now`} run={run} />
            <Button variant="ghost" onClick={() => setAsking(false)}>Stay</Button>
        </div>
    );
}

function Account({ user }: { user: AuthUser }) {
    const { refresh } = useAuth();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    /** Nobody is signed in here any more. */
    const leave = async () => {
        queryClient.clear();
        await refresh();
        navigate('/');
    };
    return (
        <div className="mx-auto max-w-xl">
            <h1 className="mb-6 text-3xl font-semibold">My account</h1>

            <Part title="Name" text={<>Visitors see it next to your works and next to your reviews of books. {user.role === 'artist' && <>The page about you has a name of its own, in <Link to="/dashboard/profile" className="underline">your public profile</Link>.</>}</>}>
                <Form button="Save the name" done="Saved." run={async (typed) => { await api.patch('/me', { name: typed('name').trim() }); await refresh(); }}>
                    <Input key={user.name} label="Your name" name="name" required maxLength={255} autoComplete="name" defaultValue={user.name} />
                </Form>
            </Part>

            <Part title="E-mail address" text={<>You sign in with <strong className="break-all">{user.email}</strong>. We send a link to the new address. The address changes when you open the link while you are signed in.</>}>
                <Form button="Send the link" done="We have sent you a link. It works for one hour. Please look also in the folder for spam." run={(typed) => requestEmailChange(typed('current'), typed('email').trim())}>
                    <Input label="Your new e-mail address" name="email" type="email" required maxLength={255} autoComplete="email" />
                    <Current />
                </Form>
            </Part>

            <Part title="Password" text="Every other device is signed out. You stay signed in here.">
                <Form button="Change the password" done="Your password is changed." run={(typed) => changePassword(typed('current'), typed('password'))}>
                    <input type="text" name="username" autoComplete="username" value={user.email} readOnly hidden />
                    <Current />
                    <Input label="Your new password (at least 8 characters)" name="password" type="password" required minLength={8} autoComplete="new-password" />
                </Form>
            </Part>

            <Part title="Other devices" text="Did you sign in on a computer that is not yours? This signs you out everywhere, also here. On other devices it can take up to 15 minutes.">
                <Form button="Sign out everywhere" run={async () => { await logoutEverywhere(); await leave(); }} />
            </Part>

            <Part title="Works that you keep" text="Use the button Keep on the page of a work, and find it again here.">
                <Link to="/watchlist" className="text-sm underline underline-offset-2">See the works that you keep</Link>
            </Part>

            <Galleries user={user} />

            <Part title="Your income" text="Your share of the works and books that you sold.">
                <Link to="/dashboard/income" className="text-sm underline underline-offset-2">See your income</Link>
            </Part>

            <Part title="Problems with a purchase or a sale" text="Report them beside the work, under My offers, Won lots or My sales.">
                <Link to="/reports" className="text-sm underline underline-offset-2">See your reports and our answers</Link>
            </Part>

            <Part title="Your data" text="What we keep about you, as one file: your account and profile, works, sales, offers, bids, purchases, deliveries, donations, consents, reports, collections and roles in galleries. Write to us if you need more.">
                <Form button="Download my data" done="The file is in your downloads." run={async () => {
                    const { data } = await api.get<Blob>('/me/export', { responseType: 'blob' });
                    saveFile(data, 'arteuction-export.json');
                }} />
            </Part>

            <Part title="Delete the account" text={<>
                Your name, e-mail address, public profile and collections are deleted, you leave your galleries, and nobody can sign in any more. We must keep the records of sales, bids and deliveries.
                A delivery keeps the name and the address that you gave for it. Your works stay on the website with their pictures and texts, without your name.
                Write to us first if you want them removed, or if we still owe you money: afterwards we cannot reach you. While a sale is open, the account cannot be deleted.
            </>}>
                {user.role === 'admin' ? <p className="text-sm">The account of an administrator cannot be deleted. Another administrator must change your role first.</p> : <Erase onErased={leave} />}
            </Part>
        </div>
    );
}

export default function AccountPage() {
    useDocTitle('My account');
    const { user } = useAuth();
    if (!user) return (
        <div className="py-16 text-center">
            <p className="mb-4 text-[var(--color-text-muted)]">Sign in to see your account.</p>
            <Link to="/login" className="text-[var(--color-accent)] hover:underline">Sign in</Link>
        </div>
    );
    return <Account user={user} />;
}
