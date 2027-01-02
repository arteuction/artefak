import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { Button, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type PaginatedResponse, type Publication } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { day } from '@/lib/format';

type Review = { id: number; user_id: number; rating: number; headline: string | null; body: string | null; created_at: string | null; user: { id: number; name: string } | null };

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';
const LABEL = 'mb-1 block text-sm font-medium';
const RATINGS = [[5, 'very good'], [4, 'good'], [3, 'fair'], [2, 'poor'], [1, 'very poor']] as const;

function ReviewForm({ book }: { book: Publication }) {
    const id = useId();
    const answer = useRef<HTMLParagraphElement>(null);
    const send = useMutation({ networkMode: 'always', mutationFn: (body: object) => api.post(`/books/${book.slug}/reviews`, body) });
    useEffect(() => { if (send.isSuccess) answer.current?.focus(); }, [send.isSuccess]);

    if (send.isSuccess) return <p ref={answer} tabIndex={-1} role="status" className="text-sm focus:outline-none">Thank you. We read your review first. After that everybody can see it here.</p>;
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const typed = (field: string) => String(values.get(field) ?? '').trim();
        if (!send.isPending) send.mutate({ rating: Number(typed('rating')), headline: typed('headline') || null, body: typed('body') || null });
    };
    return (
        <form onSubmit={submit} aria-label="Write a review" className="space-y-3 rounded-[var(--radius-md)] border border-[var(--color-border)] p-4">
            <h3 className="font-medium">Write a review</h3>
            <p className="text-sm text-[var(--color-text-muted)]">We read it first. After that everybody can see it, with your name. You can write one review for each book.</p>
            <div>
                <label htmlFor={`${id}rating`} className={LABEL}>Your rating</label>
                <select id={`${id}rating`} name="rating" required defaultValue="" className={FIELD}>
                    <option value="" disabled>Choose</option>
                    {RATINGS.map(([value, meaning]) => <option key={value} value={value}>{value}, {meaning}</option>)}
                </select>
            </div>
            <div>
                <label htmlFor={`${id}headline`} className={LABEL}>Headline (optional)</label>
                <input id={`${id}headline`} name="headline" maxLength={160} className={FIELD} />
            </div>
            <div>
                <label htmlFor={`${id}body`} className={LABEL}>Text (optional)</label>
                <textarea id={`${id}body`} name="body" maxLength={5000} rows={4} className={FIELD} />
            </div>
            <Button type="submit" size="sm" loading={send.isPending}>Send the review</Button>
            {send.isError && <p role="alert" className="text-xs text-red-600">{errorMessage(send.error, 'No answer from the server. Please try again.')}</p>}
        </form>
    );
}

/** What readers wrote about a book. Who has the book can write too. */
export default function Reviews({ book }: { book: Publication }) {
    const { user } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['book-reviews', book.slug, page], placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<Review>>(`/books/${book.slug}/reviews`, { params: { page } })).data,
    });
    const canWrite = user && (book.is_free || book.access === 'purchased') && !data?.data.some((review) => review.user_id === user.id);
    return (
        <section aria-label="Reviews" className="mt-10">
            <h2 className="mb-1 text-lg font-medium">Reviews</h2>
            {book.avg_rating != null && !!book.review_count && (
                <p className="mb-3 text-sm text-[var(--color-text-muted)]">{Number(book.avg_rating).toFixed(1)} out of 5, from {book.review_count === 1 ? 'one review' : `${book.review_count} reviews`}</p>
            )}
            {isLoading && <div className="flex justify-center py-6"><Spinner /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'The reviews could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <p className="mb-4 text-sm text-[var(--color-text-muted)]">No reviews yet.</p>}
            <ul className="mb-6 space-y-4">
                {data?.data.map((review) => (
                    <li key={review.id} className="border-l-2 border-[var(--color-border)] pl-4 text-sm">
                        <p className="font-medium">{review.rating} out of 5{review.headline && <>: <span className="break-words">{review.headline}</span></>}</p>
                        <p className="text-xs text-[var(--color-text-muted)]">{[review.user?.name, review.created_at && day(review.created_at)].filter(Boolean).join(', ')}</p>
                        {review.body && <p className="mt-1 whitespace-pre-line break-words">{review.body}</p>}
                    </li>
                ))}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
            {canWrite && <div className="mt-6"><ReviewForm book={book} /></div>}
        </section>
    );
}
