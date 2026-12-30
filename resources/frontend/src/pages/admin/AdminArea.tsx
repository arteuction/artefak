import { Link, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '@/context/AuthContext';
import NotFoundPage from '@/pages/NotFoundPage';
import { ArtworksPage, AuctionsPage, ConsignmentsPage, DisputesPage, EvidencePage } from './ArtPages';
import { MismatchesPage, TransfersPage } from './MoneyPages';
import OperationsPage from './OperationsPage';
import UsersPage from './UsersPage';

const PAGES = [
    ['operations', 'Operations', OperationsPage],
    ['users', 'Users', UsersPage],
    ['artworks', 'Artworks', ArtworksPage],
    ['evidence', 'Evidence', EvidencePage],
    ['auctions', 'Auctions', AuctionsPage],
    ['consignments', 'Consignments', ConsignmentsPage],
    ['disputes', 'Disputes', DisputesPage],
    ['mismatches', 'Mismatches', MismatchesPage],
    ['transfers', 'Transfers', TransfersPage],
] as const;

/** Every page under /admin. The server checks the role again on every request. */
export default function AdminArea() {
    const { user, loading } = useAuth();
    if (loading) return null;
    if (user?.role !== 'admin') return (
        <div className="py-16 text-center text-[var(--color-text-muted)]">
            {user ? <p>Only administrators can open this page.</p> : <Link to="/login" className="underline">Sign in</Link>}
        </div>
    );
    return (
        <>
            <nav aria-label="Administration" className="mb-8 flex flex-wrap gap-x-5 gap-y-2 border-b border-[var(--color-border)] pb-3 text-sm">
                {PAGES.map(([path, name]) => (
                    <NavLink key={path} to={`/admin/${path}`}
                        className={({ isActive }) => (isActive ? 'font-medium' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]')}>
                        {name}
                    </NavLink>
                ))}
            </nav>
            <Routes>
                <Route index element={<Navigate to="/admin/operations" replace />} />
                {PAGES.map(([path, , Page]) => <Route key={path} path={path} element={<Page />} />)}
                <Route path="*" element={<NotFoundPage />} />
            </Routes>
        </>
    );
}
