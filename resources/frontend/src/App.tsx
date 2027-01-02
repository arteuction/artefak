import { Routes, Route } from 'react-router-dom';
import { lazy, Suspense } from 'react';
import { AuthProvider } from './context/AuthContext';
import Layout from './components/Layout';
import LoadBoundary from './components/LoadBoundary';
import { Spinner } from './components/ui';
import ArtworkListPage from './pages/ArtworkListPage';
import ArtworkDetailPage from './pages/ArtworkDetailPage';
import AuctionListPage from './pages/AuctionListPage';
import AuctionRoomPage from './pages/AuctionRoomPage';
import ArtistListPage from './pages/ArtistListPage';
import ArtistProfilePage from './pages/ArtistProfilePage';
import AccountPage from './pages/AccountPage';
import ConfirmEmailPage from './pages/ConfirmEmailPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import VerifyEmailPage from './pages/VerifyEmailPage';
import ForgotPasswordPage from './pages/ForgotPasswordPage';
import ResetPasswordPage from './pages/ResetPasswordPage';
import ReportsPage from './pages/ReportsPage';
import ConsignPage from './pages/artist/ConsignPage';
import DashboardPage from './pages/artist/DashboardPage';
import ArtworkCreatePage from './pages/artist/ArtworkCreatePage';
import ArtworkEditPage from './pages/artist/ArtworkEditPage';
import IncomePage from './pages/artist/IncomePage';
import MyProfilePage from './pages/artist/MyProfilePage';
import SalesPage from './pages/artist/SalesPage';
import SellPage from './pages/artist/SellPage';
import OfferListPage from './pages/buyer/OfferListPage';
import BidsPage from './pages/buyer/BidsPage';
import WatchlistPage from './pages/buyer/WatchlistPage';
import WonLotsPage from './pages/buyer/WonLotsPage';
import ConsignmentListPage from './pages/gallery/ConsignmentListPage';
import LibraryHomePage from './pages/library/LibraryHomePage';
import MyBooksPage from './pages/library/MyBooksPage';
import PublicationListPage from './pages/library/PublicationListPage';
import PublicationDetailPage from './pages/library/PublicationDetailPage';
import VenueListPage from './pages/metro/VenueListPage';
import VenueDetailPage from './pages/metro/VenueDetailPage';
import QrScanPage from './pages/metro/QrScanPage';
import RoutePage from './pages/metro/RoutePage';
import GalleryListPage from './pages/metro/GalleryListPage';
import GalleryPage from './pages/metro/GalleryPage';
import OfferManagePage from './pages/gallery/OfferManagePage';
import NotFoundPage from './pages/NotFoundPage';

/** Only administrators need these pages, so nobody else downloads them. */
const AdminArea = lazy(() => import('./pages/admin/AdminArea'));

const DesignLabPage = import.meta.env.DEV
    ? lazy(() => import('./pages/DesignLabPage'))
    : null;

export default function App() {
    return (
        <AuthProvider>
            <Routes>
                <Route element={<Layout />}>
                    <Route index element={<ArtworkListPage />} />
                    <Route path="artworks" element={<ArtworkListPage />} />
                    <Route path="artworks/:slug" element={<ArtworkDetailPage />} />
                    <Route path="auctions" element={<AuctionListPage />} />
                    <Route path="auctions/:id" element={<AuctionRoomPage />} />
                    <Route path="auctions/:id/live" element={<AuctionRoomPage />} />
                    <Route path="artists" element={<ArtistListPage />} />
                    <Route path="artists/:slug" element={<ArtistProfilePage />} />
                    <Route path="login" element={<LoginPage />} />
                    <Route path="register" element={<RegisterPage />} />
                    <Route path="verify-email" element={<VerifyEmailPage />} />
                    <Route path="forgot-password" element={<ForgotPasswordPage />} />
                    <Route path="reset-password" element={<ResetPasswordPage />} />
                    <Route path="confirm-email" element={<ConfirmEmailPage />} />
                    <Route path="account" element={<AccountPage />} />
                    <Route path="dashboard" element={<DashboardPage />} />
                    <Route path="dashboard/artworks/new" element={<ArtworkCreatePage />} />
                    <Route path="dashboard/artworks/:slug/edit" element={<ArtworkEditPage />} />
                    <Route path="dashboard/artworks/:slug/sell" element={<SellPage />} />
                    <Route path="dashboard/artworks/:slug/consign" element={<ConsignPage />} />
                    <Route path="dashboard/profile" element={<MyProfilePage />} />
                    <Route path="dashboard/sales" element={<SalesPage />} />
                    <Route path="dashboard/income" element={<IncomePage />} />
                    <Route path="reports" element={<ReportsPage />} />
                    <Route path="offers" element={<OfferListPage />} />
                    <Route path="bids" element={<BidsPage />} />
                    <Route path="watchlist" element={<WatchlistPage />} />
                    <Route path="wins" element={<WonLotsPage />} />
                    <Route path="library" element={<LibraryHomePage />} />
                    <Route path="library/books" element={<PublicationListPage />} />
                    <Route path="library/mine" element={<MyBooksPage />} />
                    <Route path="library/:slug" element={<PublicationDetailPage />} />
                    <Route path="metro" element={<VenueListPage />} />
                    <Route path="metro/:slug" element={<VenueDetailPage />} />
                    <Route path="metro/scan" element={<QrScanPage />} />
                    <Route path="metro/routes/:id" element={<RoutePage />} />
                    <Route path="galleries" element={<GalleryListPage />} />
                    <Route path="galleries/:slug" element={<GalleryPage />} />
                    <Route path="gallery/consignments" element={<ConsignmentListPage />} />
                    <Route path="gallery/offers" element={<OfferManagePage />} />
                    <Route path="admin/*" element={<LoadBoundary><Suspense fallback={<Spinner />}><AdminArea /></Suspense></LoadBoundary>} />
                    {import.meta.env.DEV && DesignLabPage && (
                        <Route path="design-lab" element={
                            <Suspense fallback={null}>
                                <DesignLabPage />
                            </Suspense>
                        } />
                    )}
                    <Route path="*" element={<NotFoundPage />} />
                </Route>
            </Routes>
        </AuthProvider>
    );
}
