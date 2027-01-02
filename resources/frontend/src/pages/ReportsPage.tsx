import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { Badge, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { time } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';

type Report = {
    id: number; type: string; status: 'open' | 'under_review' | 'resolved' | 'dismissed'; description: string; resolution: string | null;
    created_at: string | null; resolved_at: string | null; artwork: { id: number; title: string; slug: string } | null;
};

const STATUS = { open: 'Sent', under_review: 'We are looking at it', resolved: 'Solved', dismissed: 'Closed' } as const;
const LINK = 'underline underline-offset-2';

/** The problems that the user has reported, with our answers. */
export default function ReportsPage() {
    useDocTitle('My reports');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['my-reports', page], enabled: !!user, placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<Report>>('/disputes', { params: { page, mine: 1 } })).data,
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center text-[var(--color-text-muted)]"><Link to="/login" className={LINK}>Sign in</Link> to see your reports.</p>;
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">My reports</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'Your reports could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="Nothing reported" description="When something is wrong with a purchase or a sale, report it beside that work." />}
            <ul className="space-y-4">
                {data?.data.map((report) => (
                    <li key={report.id} className="rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4 text-sm">
                        <div className="flex items-start justify-between gap-3">
                            {report.artwork ? <Link to={`/artworks/${report.artwork.slug}`} className="text-base font-medium hover:underline">{report.artwork.title}</Link> : <span className="text-base font-medium">Report {report.id}</span>}
                            <Badge variant={report.status === 'resolved' ? 'sold' : 'default'}>{STATUS[report.status]}</Badge>
                        </div>
                        {report.created_at && <p className="text-xs text-[var(--color-text-muted)]">{time(report.created_at)}</p>}
                        <p className="mt-2 whitespace-pre-line break-words">{report.description}</p>
                        {report.resolution && <p className="mt-3 whitespace-pre-line break-words border-l-2 border-[var(--color-border)] pl-3"><span className="font-medium">Our answer: </span>{report.resolution}</p>}
                    </li>
                ))}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
