import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Action from '@/components/admin/Action';
import AdminList from '@/components/admin/AdminList';
import { LIVE } from '@/components/admin/live';
import SmallForm, { FIELD, Refusal, personWith, reason } from '@/components/admin/SmallForm';
import Status from '@/components/admin/Status';
import When from '@/components/admin/When';
import { Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { price, words } from '@/lib/format';
import { toCents } from '@/lib/money';
import { useDocTitle } from '@/lib/useDocTitle';

type Named = { id: number; name: string };
type BookRow = { id: number; title: string; slug: string; status: string; is_free: boolean; price_cents: number; currency: string; created_at: string | null; authors: string[]; files: number; readers: number };
type BookFile = { id: number; type: string; version: number; filename: string; size_bytes: number; status: string };
type Book = {
    id: number; title: string; slug: string; status: string; owner: Named; description: string | null; short_description: string | null; isbn: string | null; publisher: string | null;
    language: string | null; edition: string | null; page_count: number | null; publication_year: number | null; country_origin: string | null; price_cents: number; currency: string;
    is_free: boolean; is_featured: boolean; preview_pages: number; review_note: string | null; category_ids: number[];
    authors: { id: number; share_bps: number; author: Named }[]; files: BookFile[];
};
type Category = { id: number; name: string; slug: string; parent_id: number | null; is_active: boolean; books: number };

const LINK = 'underline underline-offset-2';
const LABEL = 'mb-1 block text-sm font-medium';
const bookLink = (book: { id: number; title: string }) => <Link to={`/admin/books/${book.id}`} className={LINK}>{book.title}</Link>;

export function BooksPage() {
    return (
        <AdminList<BookRow> title="Books" url="/admin/books" search="Title, author or ISBN"
            beside={<span className="flex gap-4 text-sm"><Link to="/admin/book-categories" className={LINK}>Categories</Link><Link to="/admin/books/new" className={LINK}>New book</Link></span>}
            filters={[{ param: 'status', label: 'Status', values: ['draft', 'pending_review', 'published', 'rejected', 'unpublished'] }]}
            columns={[
                { head: 'Title', cell: bookLink },
                { head: 'Authors', cell: (row) => row.authors.join(', ') },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Price', cell: (row) => (row.is_free ? 'Free' : price(row.price_cents, row.currency)) },
                { head: 'Text', cell: (row) => (row.files > 0 ? 'Yes' : 'Missing') },
                { head: 'Readers', cell: (row) => row.readers },
                { head: 'Added', cell: (row) => <When at={row.created_at} /> },
            ]} />
    );
}

function useCategories() {
    return useQuery({ queryKey: ['admin', 'book-categories'], queryFn: async () => (await api.get<{ data: Category[] }>('/admin/book-categories')).data.data, ...LIVE });
}

const TEXTS = [
    ['short_description', 'Short description', 500], ['isbn', 'ISBN', 20], ['publisher', 'Publisher', 200], ['language', 'Language, for example bg', 10],
    ['edition', 'Edition', 50], ['country_origin', 'Country', 60],
] as const;
const NUMBERS = [['page_count', 'Pages', 1, 65_535], ['publication_year', 'Year', 1901, 2155], ['preview_pages', 'Pages to look into', 0, 65_535]] as const;

/** A new book, or another description of one. Sends only what was changed: the rest may be newer than this form. */
function BookForm({ book, onSaved }: { book?: Book; onSaved: (id: number) => void }) {
    const queryClient = useQueryClient();
    const categories = useCategories();
    const [before] = useState(book);
    const save = useMutation({
        networkMode: 'always',
        mutationFn: async (form: FormData) => {
            const value = (name: string) => String(form.get(name) ?? '').trim();
            const cents = toCents(value('price') || '0');
            const inEuro = !before || before.currency === 'EUR' || value('price') !== ''; // 20 leva must not become 20 euro
            if (cents === null) throw new Refusal('The price must be an amount such as 12.50.');
            const all: Record<string, unknown> = {
                title: value('title'), description: value('description') || null, ...(inEuro && { price_cents: cents, currency: 'EUR' }), is_free: form.get('is_free') === 'on', is_featured: form.get('is_featured') === 'on',
                category_ids: form.getAll('category').map(Number).sort((a, b) => a - b),
                ...Object.fromEntries(TEXTS.map(([name]) => [name, value(name) || null])),
                ...Object.fromEntries(NUMBERS.map(([name]) => [name, value(name) === '' ? (name === 'preview_pages' ? 0 : null) : Number(value(name))])),
            };
            if (!before) return (await api.post<{ data: { id: number } }>('/admin/books', { ...all, owner_id: await personWith(value('owner')) })).data.data;
            const old = { ...before, ...(before.currency !== 'EUR' && { price_cents: null }), category_ids: [...before.category_ids].sort((a, b) => a - b) } as Record<string, unknown>;
            // Without the list of categories nobody could choose, so they stay as they are.
            const changed = Object.entries(all).filter(([name, now]) => JSON.stringify(now) !== JSON.stringify(old[name]) && (name !== 'category_ids' || categories.data));
            return changed.length === 0 ? before : (await api.patch<{ data: { id: number } }>(`/admin/books/${before.id}`, Object.fromEntries(changed))).data.data;
        },
        onSuccess: async ({ id }) => { await queryClient.invalidateQueries({ queryKey: ['admin'] }); onSaved(id); },
    });
    if (categories.isLoading) return <Spinner />;
    return (
        <form onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); save.mutate(new FormData(event.currentTarget)); }} aria-label={before ? 'Change the book' : 'New book'} className="max-w-2xl space-y-4">
            <label className="block"><span className={LABEL}>Title</span><input name="title" required maxLength={255} defaultValue={before?.title} className={FIELD} /></label>
            {!before && <label className="block"><span className={LABEL}>E-mail of the person who sells the book</span><input name="owner" type="email" required className={FIELD} /></label>}
            <label className="block"><span className={LABEL}>Description</span><textarea name="description" rows={6} maxLength={65_000} defaultValue={before?.description ?? ''} className={FIELD} /></label>
            <div className="grid gap-4 sm:grid-cols-2">
                {TEXTS.map(([name, label, max]) => <label key={name}><span className={LABEL}>{label}</span><input name={name} maxLength={max} defaultValue={before?.[name] ?? ''} className={FIELD} /></label>)}
                {NUMBERS.map(([name, label, min, max]) => <label key={name}><span className={LABEL}>{label}</span><input name={name} type="number" min={min} max={max} defaultValue={before?.[name] ?? ''} className={FIELD} /></label>)}
                <label><span className={LABEL}>Price in euro{before && before.currency !== 'EUR' && ` (now ${price(before.price_cents, before.currency)})`}</span>
                    <input name="price" inputMode="decimal" defaultValue={before?.currency === 'EUR' ? (before.price_cents / 100).toFixed(2) : ''} className={FIELD} /></label>
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="is_free" defaultChecked={before?.is_free} /> Everybody reads it for free</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="is_featured" defaultChecked={before?.is_featured} /> Show it first</label>
            {categories.data && categories.data.length > 0 && (
                <fieldset>
                    <legend className={LABEL}>Categories</legend>
                    <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                        {categories.data.map((category) => (
                            <label key={category.id} className="flex items-center gap-2">
                                <input type="checkbox" name="category" value={category.id} defaultChecked={before?.category_ids.includes(category.id)} /> {category.name}{!category.is_active && ' (hidden)'}
                            </label>
                        ))}
                    </div>
                </fieldset>
            )}
            {categories.isError && <p className="text-sm text-[var(--color-text-muted)]">The categories could not be loaded. They stay as they are.</p>}
            {save.isError && <p role="alert" className="text-sm text-red-600">{reason(save.error)}</p>}
            <Button size="sm" type="submit" loading={save.isPending}>{before ? 'Save' : 'Create as a draft'}</Button>
        </form>
    );
}

const back = (to: string, label: string) => <Link to={to} className="text-sm text-[var(--color-text-muted)]">← {label}</Link>;
const Section = ({ title, children }: { title: string; children: ReactNode }) => <section aria-label={title} className="mt-10"><h2 className="mb-3 text-xl font-semibold">{title}</h2>{children}</section>;

export function NewBookPage() {
    useDocTitle('New book');
    const navigate = useNavigate();
    return <div>{back('/admin/books', 'Books')}<h1 className="mb-6 mt-2 text-3xl font-semibold">New book</h1><BookForm onSaved={(id) => navigate(`/admin/books/${id}`, { replace: true })} /></div>;
}

/** "70" and "12.5" percent are 7000 and 1250 basis points. */
function toBps(text: string): number {
    const bps = toCents(text);
    if (bps === null || bps < 1 || bps > 10_000) throw new Refusal('The share must be a percentage up to 100, such as 50 or 33.33.');
    return bps;
}

function Authors({ book }: { book: Book }) {
    const total = book.authors.reduce((sum, { share_bps }) => sum + share_bps, 0);
    return (
        <Section title="Authors">
            <p className="mb-3 text-sm text-[var(--color-text-muted)]">The shares divide what the authors get. Together they have to be 100%{total !== 10_000 && `, now they are ${total / 100}%`}.</p>
            <ul className="mb-4 space-y-2 text-sm">
                {book.authors.map((row) => (
                    <li key={row.id} className="flex flex-wrap items-center gap-3">
                        <span>{row.author.name}, {row.share_bps / 100}%</span>
                        <Action label="Remove" about={row.author.name} question="Sales that were divided already stay as they are." run={() => api.delete(`/books/${book.id}/authors/${row.id}`)} />
                    </li>
                ))}
            </ul>
            <SmallForm name="Add an author" button="Add" fields={[{ name: 'email', label: 'E-mail', type: 'email', required: true }, { name: 'share', label: 'Share in %', inputMode: 'decimal', required: true, size: 6 }]}
                run={async ({ email, share }) => { const share_bps = toBps(share); return api.post(`/books/${book.id}/authors`, { author_id: await personWith(email), share_bps }); }} />
        </Section>
    );
}

const MAX_BYTES = 524_288_000;
const KINDS = { full: 'The whole book', preview: 'Part to look into', audio_preview: 'Part to listen to', cover: 'Cover' } as const;

/** Sends a file in three steps: its fingerprint to us, the file to the storage, and then the server compares both. */
async function upload(bookId: number, type: string, file: File): Promise<unknown> {
    if (file.size === 0) throw new Refusal('Please choose a file.');
    if (file.size > MAX_BYTES) throw new Refusal('The file is larger than 500 MB.');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
    const mime = file.type || 'application/octet-stream';
    const { data } = await api.post<{ data: { id: number }; upload_url: string }>(`/books/${bookId}/files/upload-intent`, {
        filename: file.name, type, mime, size_bytes: file.size, sha256: [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    });
    const sent = await fetch(data.upload_url, { method: 'PUT', body: file, headers: { 'Content-Type': mime } }).catch(() => null);
    if (!sent?.ok) throw new Refusal('The storage did not take the file. Remove the unfinished row and try again.');
    return api.post(`/book-files/${data.data.id}/complete`);
}

function Files({ book }: { book: Book }) {
    const queryClient = useQueryClient();
    const [round, setRound] = useState(0);
    const send = useMutation({
        networkMode: 'always',
        mutationFn: (form: FormData) => upload(book.id, String(form.get('type')), form.get('file') as File),
        onSuccess: () => setRound((n) => n + 1),
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['admin'] }), // also an unfinished row has to be seen
    });
    return (
        <Section title="Files">
            <ul className="mb-4 space-y-2 text-sm">
                {book.files.map((file) => {
                    const about = `${file.filename}, version ${file.version}`;
                    return (
                        <li key={file.id} className="flex flex-wrap items-center gap-3">
                            <span>{KINDS[file.type as keyof typeof KINDS] ?? words(file.type)}: {about}, {Math.max(1, Math.round(file.size_bytes / 1024)).toLocaleString('en-GB')} KB</span><Status value={file.status} />
                            {file.status === 'processing' && !send.isPending && <Action label="Check again" about={about} run={() => api.post(`/book-files/${file.id}/complete`)} />}
                            {file.status === 'published' && <Action label="Withdraw" about={about} question="Readers get the version before it, if there is one." run={() => api.patch(`/books/${book.id}/files/${file.id}`, { status: 'rejected' })} />}
                            {file.status !== 'published' && !send.isPending && <Action label="Remove" about={about} question="This cannot be undone." run={() => api.delete(`/books/${book.id}/files/${file.id}`)} />}
                        </li>
                    );
                })}
            </ul>
            <form key={round} aria-label="Add a file" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); send.mutate(new FormData(event.currentTarget)); }} className="flex flex-wrap items-end gap-3">
                <label className="text-xs text-[var(--color-text-muted)]"><span className="mb-1 block">What it is</span>
                    <select name="type" className={FIELD}>{Object.entries(KINDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
                </label>
                <label className="text-xs text-[var(--color-text-muted)]"><span className="mb-1 block">File, up to 500 MB</span><input type="file" name="file" required className="text-sm" /></label>
                <Button size="sm" type="submit" loading={send.isPending}>Add</Button>
            </form>
            {send.isPending && <p role="status" className="mt-2 text-sm text-[var(--color-text-muted)]">The file is being sent and checked. Please stay on this page.</p>}
            {send.isError && <p role="alert" className="mt-2 text-sm text-red-600">{reason(send.error)}</p>}
        </Section>
    );
}

export function BookPage() {
    const { id } = useParams<{ id: string }>();
    const [editing, setEditing] = useState(false);
    const { data: book, isError, error } = useQuery({ queryKey: ['admin', 'book', id], queryFn: async () => (await api.get<{ data: Book }>(`/admin/books/${id}`)).data.data, ...LIVE });
    useDocTitle(book?.title ?? 'Book');
    if (!book) return isError ? <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'The book could not be loaded. Please try again.')}</p> : <Spinner />;
    const published = book.status === 'published';
    const missing = [
        !book.files.some(({ type, status }) => type === 'full' && status === 'published') && 'It has no text yet, so nobody can download it.',
        !book.is_free && book.authors.reduce((sum, { share_bps }) => sum + share_bps, 0) !== 10_000 && 'The shares of the authors are not 100%, so it cannot be sold.',
    ].filter((text) => text !== false);
    return (
        <div>
            {back('/admin/books', 'Books')}
            <div className="mb-2 mt-2 flex flex-wrap items-center gap-3"><h1 className="text-3xl font-semibold">{book.title}</h1><Status value={book.status} /></div>
            <p className="mb-4 text-sm text-[var(--color-text-muted)]">
                Sold by {book.owner.name}. {book.is_free ? 'Free' : price(book.price_cents, book.currency)}. <Link to={`/admin/book-access?book_id=${book.id}`} className={LINK}>Who can read it</Link>
                {published && <>. <Link to={`/library/${book.slug}`} className={LINK}>As visitors see it</Link></>}
            </p>
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">The book could not be read again, so this may be out of date.</p>}
            {missing.map((text) => <p key={text} className="mb-4 max-w-2xl rounded-[var(--radius-sm)] bg-amber-50 px-4 py-3 text-sm text-amber-800">{text}</p>)}
            <div className="mb-6 flex flex-wrap items-start gap-3">
                {published
                    ? <Action label="Take out of the library" about={book.title} question="Nobody can find or buy it. Who has it already can still read it." run={() => api.patch(`/books/${book.id}/unpublish`)} />
                    : <Action label="Publish" about={book.title} question="Everybody will see the book." run={() => api.patch(`/books/${book.id}/publish`)} />}
                {!editing && <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>Change the description</Button>}
            </div>
            {editing && <><BookForm book={book} onSaved={() => setEditing(false)} /><Button size="sm" variant="ghost" className="mt-2" onClick={() => setEditing(false)}>Cancel</Button></>}
            <Authors book={book} />
            <Files book={book} />
            <Section title="Give the book to somebody">
                <SmallForm name="Give access" button="Give access" fields={[{ name: 'email', label: 'E-mail', type: 'email', required: true }]}
                    run={async ({ email }) => api.post(`/books/${book.id}/grant`, { user_id: await personWith(email) })} />
            </Section>
        </div>
    );
}

type Access = { id: number; source: string; granted_at: string; revoked_at: string | null; book: { id: number; title: string }; user: Named & { email: string } };

export function BookAccessPage() {
    return (
        <AdminList<Access> title="Readers" url="/admin/book-entitlements" search="Reader or book" only={{ book_id: 'Book number' }}
            filters={[{ param: 'source', label: 'How they got it', values: ['paid', 'free', 'promotional', 'admin'] }]}
            columns={[
                { head: 'Reader', cell: (row) => row.user.name }, { head: 'E-mail', cell: (row) => row.user.email }, { head: 'Book', cell: (row) => bookLink(row.book) },
                { head: 'How', cell: (row) => (row.source === 'admin' ? 'From us' : words(row.source)) }, { head: 'Since', cell: (row) => <When at={row.granted_at} /> },
                { head: 'Ended', cell: (row) => <When at={row.revoked_at} /> },
            ]}
            actions={(row) => !row.revoked_at && (
                <Action label="End the access" about={`${row.book.title} for ${row.user.name}`} run={() => api.delete(`/book-entitlements/${row.id}`)}
                    question={row.source === 'paid' ? 'This reader has paid. Ending the access gives no money back.' : 'You can give the book again later.'} />
            )} />
    );
}

type Review = { id: number; rating: number; headline: string | null; body: string | null; is_approved: boolean; created_at: string | null; book: { id: number; title: string }; user: Named };

export function BookReviewsPage() {
    return (
        <AdminList<Review> title="Reviews of books" url="/admin/book-reviews" search="Title of the book"
            filters={[{ param: 'state', label: 'State', values: ['waiting', 'approved'] }]}
            columns={[
                { head: 'Book', cell: (row) => bookLink(row.book) }, { head: 'Written by', cell: (row) => row.user.name }, { head: 'Stars', cell: (row) => row.rating },
                { head: 'Review', cell: (row) => <div className="max-w-md whitespace-pre-line break-words">{row.headline && <p className="font-medium">{row.headline}</p>}{row.body}</div> },
                { head: 'Written', cell: (row) => <When at={row.created_at} /> },
            ]}
            actions={(row) => {
                const about = `Review of ${row.book.title} by ${row.user.name}`;
                return (
                    <>
                        {!row.is_approved && <Action label="Show to everybody" about={about} run={() => api.patch(`/books/${row.book.id}/reviews/${row.id}/approve`)} />}
                        <Action label="Remove" about={about} question="This cannot be undone." run={() => api.delete(`/books/${row.book.id}/reviews/${row.id}`)} />
                    </>
                );
            }} />
    );
}

export function BookCategoriesPage() {
    useDocTitle('Categories of books');
    const { data, isError, error } = useCategories();
    const names = new Map(data?.map(({ id, name }) => [id, name]));
    return (
        <div>
            {back('/admin/books', 'Books')}
            <h1 className="mb-6 mt-2 text-3xl font-semibold">Categories of books</h1>
            <SmallForm name="New category" button="Add" fields={[{ name: 'name', label: 'Name', required: true, maxLength: 120 }, { name: 'slug', label: 'Name in the link, when another category has this name', maxLength: 100 }]}
                run={({ name, slug, parent_id }) => api.post('/admin/book-categories', { name, ...(slug && { slug }), parent_id: parent_id ? Number(parent_id) : null })}>
                <label className="text-xs text-[var(--color-text-muted)]"><span className="mb-1 block">Part of</span>
                    <select name="parent_id" className={FIELD}><option value="">Nothing</option>{data?.filter(({ parent_id }) => parent_id === null).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
                </label>
            </SmallForm>
            {isError && <p role="alert" className="mt-6 text-sm text-red-600">{errorMessage(error, 'The categories could not be loaded. Please try again.')}</p>}
            {!data && !isError && <Spinner />}
            {data?.length === 0 && <p className="mt-6 text-sm text-[var(--color-text-muted)]">None yet.</p>}
            <ul className="mt-6 space-y-3 text-sm">
                {data?.map((category) => (
                    <li key={category.id} className="flex flex-wrap items-center gap-3">
                        <span>{category.parent_id !== null && `${names.get(category.parent_id)} / `}{category.name}, {category.books} {category.books === 1 ? 'book' : 'books'}{!category.is_active && ', hidden'}</span>
                        {category.is_active
                            ? <Action label="Hide" about={category.name} question="Visitors do not see the category. Its books stay." run={() => api.delete(`/admin/book-categories/${category.id}`)} />
                            : <Action label="Show" about={category.name} run={() => api.patch(`/admin/book-categories/${category.id}`, { is_active: true })} />}
                    </li>
                ))}
            </ul>
        </div>
    );
}
