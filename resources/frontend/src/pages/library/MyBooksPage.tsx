import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { Button, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { time } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';
import { downloadBook } from './download';

type MyBook = {
    id: number; source: string; granted_at: string | null;
    /** A book that we no longer show to others has no page, but its readers keep it. */
    books: { id: number; title: string; slug: string; language: string | null; page_count: number | null; has_page: boolean };
};

const LINK = 'underline underline-offset-2';
const SOURCE: Record<string, string> = { paid: 'Bought', free: 'Free book, added', admin: 'Given by us' };

function Book({ entry: { source, granted_at, books: book } }: { entry: MyBook }) {
    const download = useMutation({ networkMode: 'always', mutationFn: () => downloadBook(book.id, book.title) });
    const about = [book.page_count && `${book.page_count} pages`, book.language?.toUpperCase()].filter(Boolean).join(', ');
    return (
        <li className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4 text-sm">
            <div className="min-w-0">
                {book.has_page ? <Link to={`/library/${book.slug}`} className="text-base font-medium hover:underline">{book.title}</Link> : <span className="text-base font-medium">{book.title}</span>}
                {about && <p className="text-[var(--color-text-muted)]">{about}</p>}
                <p className="text-xs text-[var(--color-text-muted)]">{SOURCE[source] ?? 'Added'}{granted_at && ` on ${time(granted_at)}`}</p>
                {download.isError && <p role="alert" className="mt-2 text-xs text-red-600">{errorMessage(download.error, 'Download failed. Please try again.')}</p>}
            </div>
            <Button size="sm" variant="secondary" loading={download.isPending} aria-label={`Download: ${book.title}`} onClick={() => download.mutate()}>Download</Button>
        </li>
    );
}

/** The books that the user has bought or got, to download them again. */
export default function MyBooksPage() {
    useDocTitle('My books');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['my-books', page], enabled: !!user, placeholderData: keepPreviousData, staleTime: 0, ...LIVE, // a book can be a moment old
        queryFn: async () => (await api.get<PaginatedResponse<MyBook>>('/my-books', { params: { page } })).data,
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center text-[var(--color-text-muted)]"><Link to="/login" className={LINK}>Sign in</Link> to see your books.</p>;
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">My books</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'Your books could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="No books yet" description="Books that you buy or download appear here." action={<Link to="/library" className={LINK}>Go to the library</Link>} />}
            <ul className="space-y-4">{data?.data.map((entry) => <Book key={entry.id} entry={entry} />)}</ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
