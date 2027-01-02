import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { day } from '@/lib/format';
import { isStatus } from '@/lib/session';
import { useDocTitle } from '@/lib/useDocTitle';

interface Application { id: number; status: string; portfolio_url: string | null; motivation: string | null; review_note: string | null; created_at: string }
interface Profile {
    id: number; display_name: string; slug: string; bio: string | null; website: string | null; instagram_handle: string | null;
    status: 'pending' | 'under_review' | 'approved' | 'rejected' | 'suspended'; applications: Application[];
}

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';
const BOX = 'mb-6 rounded-[var(--radius-sm)] bg-[var(--color-bg-muted)] px-4 py-3 text-sm';

const LABELS: Record<string, string> = {
    display_name: 'Your name as an artist', bio: 'About you', website: 'Your website', instagram_handle: 'Your name on Instagram',
    motivation: 'Tell us about your work', portfolio_url: 'Where we can see your work',
};
/** The reason of the API, with the name that the field has on this page. */
const reason = (error: unknown) => errorMessage(error, 'No answer from the server. Please try again.').replace(/^[a-z_]+/, (field) => (LABELS[field] ? `“${LABELS[field]}”` : field));

/** People write "anna.art", and mean the page. */
const address = (typed: string) => (typed && !/^[a-z][a-z0-9+.-]*:/i.test(typed) ? `https://${typed}` : typed);

function Field({ name, hint, value, long = false, required = false, max, url = false }: {
    name: string; hint?: string; value?: string | null; long?: boolean; required?: boolean; max: number; url?: boolean;
}) {
    const id = useId();
    const all = { id, name, required, maxLength: max, defaultValue: value ?? '', className: FIELD, 'aria-describedby': hint && `${id}hint` };
    return (
        <div>
            <label htmlFor={id} className="mb-1 block text-sm font-medium">{LABELS[name]}</label>
            {long ? <textarea rows={5} {...all} /> : <input inputMode={url ? 'url' : undefined} autoCapitalize={url ? 'none' : undefined} {...all} />}
            {hint && <p id={`${id}hint`} className="mt-1 text-xs text-[var(--color-text-muted)]">{hint}</p>}
        </div>
    );
}

/** What everybody can read about the artist. Until we have accepted them, also the application. */
function ProfileForm({ profile, name, applies }: { profile: Profile | null; name: string; applies: boolean }) {
    const queryClient = useQueryClient();
    const last = profile?.applications[0];
    const save = useMutation({
        networkMode: 'always',
        mutationFn: async (form: FormData) => {
            const written = (field: string) => String(form.get(field) ?? '').trim();
            const about = { display_name: written('display_name'), bio: written('bio'), website: address(written('website')), instagram_handle: written('instagram_handle') };
            if (!profile) await api.post('/artist-profile', about); // does not change one that an attempt before has made
            await api.patch('/artist-profile', about);
            if (applies) await api.post('/artist-applications', { portfolio_url: address(written('portfolio_url')), motivation: written('motivation') });
        },
        // Also after a failure: the profile can be saved although the application was refused.
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['my-artist-profile'] }),
    });
    const submit = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); save.mutate(new FormData(event.currentTarget)); };
    return (
        <form onSubmit={submit} onChange={() => { if (save.isSuccess) save.reset(); }} className="space-y-8">
            <fieldset className="space-y-4">
                <legend className="mb-3 text-lg font-semibold">What everybody can read</legend>
                <Field name="display_name" value={profile?.display_name ?? name} required max={200} />
                <Field name="bio" value={profile?.bio} long max={5000} />
                <Field name="website" value={profile?.website} max={490} url />
                <Field name="instagram_handle" value={profile?.instagram_handle} max={31} hint="For example anna.art" />
            </fieldset>
            {applies && (
                <fieldset className="space-y-4">
                    <legend className="mb-3 text-lg font-semibold">What only we read</legend>
                    <Field name="motivation" value={last?.motivation} long required max={5000} hint="What you make, how long you have been doing it, and where you have shown it." />
                    <Field name="portfolio_url" value={last?.portfolio_url} max={490} url hint="The address of a page with pictures" />
                </fieldset>
            )}
            {save.isError && <p role="alert" className="text-sm text-red-600">{reason(save.error)}</p>}
            <div className="flex items-center gap-3">
                <Button type="submit" loading={save.isPending}>{applies ? 'Send the application' : 'Save'}</Button>
                {save.isSuccess && <span role="status" className="text-sm text-[var(--color-text-muted)]">Saved.</span>}
            </div>
        </form>
    );
}

/** Where somebody becomes an artist, and where an artist changes their public profile. */
export default function MyProfilePage() {
    const { user, loading, refresh } = useAuth();
    const { data: profile, isLoading, error } = useQuery({
        queryKey: ['my-artist-profile'], enabled: !!user,
        queryFn: async () => api.get<Profile>('/artist-profile').then(({ data }) => data, (problem) => { if (isStatus(problem, 404)) return null; throw problem; }),
    });
    const approved = profile?.status === 'approved';
    useDocTitle(approved ? 'Your public profile' : 'Sell your art');

    // The approval changed the role after this page was opened. The menu follows.
    const outdated = approved && user?.role === 'buyer';
    const [asked, setAsked] = useState(false);
    useEffect(() => { if (outdated && !asked) { setAsked(true); void refresh(); } }, [outdated, asked, refresh]);

    if (loading) return null;
    if (!user) return <p className="py-16 text-center"><Link to="/login" className="underline">Sign in</Link> or <Link to="/register" className="underline">create an account</Link> to sell your art.</p>;
    if (isLoading) return <div className="flex justify-center py-24"><Spinner size="lg" /></div>;
    if (profile === undefined) return <p role="alert" className="text-red-600">{errorMessage(error, 'Your profile could not be loaded. Please try again.')}</p>;

    const last = profile?.applications[0];
    const waiting = !approved && !!last && ['submitted', 'under_review'].includes(last.status);
    return (
        <div className="max-w-xl">
            <h1 className="mb-4 text-3xl font-semibold">{approved ? 'Your public profile' : 'Sell your art'}</h1>
            {approved && <p className="mb-6 text-sm"><Link to={`/artists/${encodeURIComponent(profile.slug)}`} className="underline underline-offset-2">See it as visitors do</Link></p>}
            {waiting && <p role="status" className={BOX}>We are reading your application of {day(last.created_at)}. We will write to {user.email} when we have decided. You can still change your profile.</p>}
            {profile?.status === 'suspended' && <p role="alert" className={BOX}>Your profile is suspended, so nobody can see it. Please write to us.</p>}
            {profile?.status === 'rejected' && !waiting && last && (
                <div role="alert" className={BOX}>
                    <p>We could not accept your application of {day(last.created_at)}.</p>
                    {last.review_note && <p className="mt-2 whitespace-pre-line">{last.review_note}</p>}
                    <p className="mt-2">You can change it and send it again.</p>
                </div>
            )}
            {!approved && !last && (
                <p className="mb-6 text-sm text-[var(--color-text-muted)]">
                    {user.role === 'artist'
                        ? 'You can sell your works, but visitors cannot see a page about you yet. Tell us about yourself. We publish it when we have read it.'
                        : user.role !== 'buyer' ? 'Tell us about yourself and your work. When we have accepted it, visitors can see a page about you. The role of your account stays as it is.'
                        : 'Tell us about yourself and your work. We read every application. When we have accepted it, you can add your works and sell them here.'}
                </p>
            )}
            {profile?.status !== 'suspended' && <ProfileForm key={`${last?.id} ${last?.status}`} profile={profile} name={user.name} applies={!approved && !waiting} />}
        </div>
    );
}
