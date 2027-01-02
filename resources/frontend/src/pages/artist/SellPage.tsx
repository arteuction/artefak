import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import SaleForm from '@/components/SaleForm';
import { Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type Artwork } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';

/** An artist puts one of their works up for sale. */
export default function SellPage() {
    useDocTitle('Sell an artwork');
    const { slug } = useParams<{ slug: string }>();
    const navigate = useNavigate();
    const { user, loading } = useAuth();
    const { data: artwork, isLoading, error } = useQuery({
        queryKey: ['artwork-edit', slug], enabled: !!user, queryFn: async () => (await api.get<Artwork>(`/artworks/${slug}`)).data,
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center"><Link to="/login" className="underline">Sign in</Link> to sell your work.</p>;
    if (isLoading) return <div className="flex justify-center py-24"><Spinner size="lg" /></div>;
    if (!artwork) return <p role="alert" className="text-red-600">{errorMessage(error, 'The artwork could not be loaded. Please try again.')}</p>;
    return (
        <div className="max-w-xl">
            <h1 className="mb-1 text-3xl font-semibold">Sell “{artwork.title}”</h1>
            <p className="mb-6 text-sm text-[var(--color-text-muted)]">This makes a draft. You can still change it, and nobody sees it before you submit it.</p>
            <SaleForm artworkId={artwork.id} onDone={() => navigate('/dashboard/sales')} onCancel={() => navigate('/dashboard')} />
        </div>
    );
}
