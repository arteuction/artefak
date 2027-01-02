import { Link, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from '@/context/AuthContext';
import NotFoundPage from '@/pages/NotFoundPage';
import ApplicationsPage from './ApplicationsPage';
import { ArtworksPage, AuctionsPage, ConsignmentsPage, DisputesPage, EvidencePage, LotsPage } from './ArtPages';
import { AuctionPage, NewAuctionPage } from './AuctionPages';
import { BookAccessPage, BookCategoriesPage, BookPage, BookReviewsPage, BooksPage, NewBookPage } from './LibraryPages';
import { MismatchesPage, TransfersPage } from './MoneyPages';
import OperationsPage from './OperationsPage';
import { ExhibitionPage, ExhibitionsPage, GalleriesPage, GalleryPage, NewExhibitionPage, NewGalleryPage, NewRoutePage, NewVenuePage, RoutePage, RoutesPage, VenuePage, VenuesPage } from './PlacesPages';
import RulesPage from './RulesPage';
import { DeliveriesPage, DirectSalesPage } from './SalesPages';
import { AuditPage, LedgerPage, PayoutsPage, RefundsPage, SettlementsPage } from './SettlementPages';
import UsersPage from './UsersPage';

const PAGES = [
    ['operations', 'Operations', OperationsPage],
    ['users', 'Users', UsersPage],
    ['applications', 'Applications', ApplicationsPage, '?status=submitted'], // those that wait
    ['artworks', 'Artworks', ArtworksPage],
    ['evidence', 'Evidence', EvidencePage],
    ['lots', 'Lots', LotsPage],
    ['auctions', 'Auctions', AuctionsPage],
    ['rules', 'Auction rules', RulesPage],
    ['deliveries', 'Deliveries', DeliveriesPage, '?fulfillment_status=preparing'], // those that we have to send
    ['direct-sales', 'Direct sales', DirectSalesPage, '?status=paid'],
    ['books', 'Books', BooksPage],
    ['book-reviews', 'Book reviews', BookReviewsPage, '?state=waiting'],
    ['book-access', 'Readers', BookAccessPage],
    ['galleries', 'Galleries', GalleriesPage],
    ['venues', 'Venues', VenuesPage],
    ['exhibitions', 'Exhibitions', ExhibitionsPage],
    ['routes', 'City routes', RoutesPage],
    ['consignments', 'Consignments', ConsignmentsPage],
    ['disputes', 'Disputes', DisputesPage],
    ['settlements', 'Settlements', SettlementsPage],
    ['ledger', 'Ledger', LedgerPage],
    ['refunds', 'Refunds', RefundsPage],
    ['mismatches', 'Mismatches', MismatchesPage],
    ['transfers', 'Transfers', TransfersPage],
    ['payouts', 'Payouts', PayoutsPage],
    ['audit', 'Audit log', AuditPage, '?group=changes'], // without the sign-ins of all users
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
                {PAGES.map(([path, name, , filter = '']) => (
                    <NavLink key={path} to={`/admin/${path}${filter}`}
                        className={({ isActive }) => (isActive ? 'font-medium' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]')}>
                        {name}
                    </NavLink>
                ))}
            </nav>
            <Routes>
                <Route index element={<Navigate to="/admin/operations" replace />} />
                {PAGES.map(([path, , Page]) => <Route key={path} path={path} element={<Page />} />)}
                <Route path="books/new" element={<NewBookPage />} />
                <Route path="books/:id" element={<BookPage />} />
                <Route path="book-categories" element={<BookCategoriesPage />} />
                <Route path="galleries/new" element={<NewGalleryPage />} />
                <Route path="galleries/:id" element={<GalleryPage />} />
                <Route path="venues/new" element={<NewVenuePage />} />
                <Route path="venues/:id" element={<VenuePage />} />
                <Route path="exhibitions/new" element={<NewExhibitionPage />} />
                <Route path="exhibitions/:id" element={<ExhibitionPage />} />
                <Route path="routes/new" element={<NewRoutePage />} />
                <Route path="routes/:id" element={<RoutePage />} />
                <Route path="auctions/new" element={<NewAuctionPage />} />
                <Route path="auctions/:id" element={<AuctionPage />} />
                <Route path="*" element={<NotFoundPage />} />
            </Routes>
        </>
    );
}
