import { Outlet, NavLink, Link, useNavigate } from 'react-router-dom';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/context/AuthContext';
import { Spinner } from '@/components/ui';
import ConfirmEmailNotice from '@/components/ConfirmEmailNotice';
import { logout } from '@/lib/auth';

export default function Layout() {
    const { user, loading, refresh } = useAuth();
    const navigate = useNavigate();
    const queryClient = useQueryClient();

    const [failed, setFailed] = useState(false);

    const handleLogout = async () => {
        setFailed(false);
        try {
            await logout();
        } catch {
            setFailed(true);
            return;
        }
        queryClient.clear(); // the next person at this computer must not see these pages
        await refresh();
        navigate('/');
    };

    const navLinkClass = ({ isActive }: { isActive: boolean }) =>
        isActive
            ? 'text-[var(--color-text)] font-medium'
            : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors';

    return (
        <div className="min-h-screen bg-[var(--color-bg)] text-[var(--color-text)]">
            <header className="border-b border-[var(--color-border)] px-6 py-4 sticky top-0 bg-[var(--color-bg)] z-10">
                <div className="mx-auto max-w-7xl flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                    <Link
                        to="/"
                        className="text-xl font-semibold tracking-tight shrink-0 hover:opacity-80 transition-opacity"
                    >
                        ARTeuCtion
                    </Link>

                    <nav className="order-last flex w-full flex-wrap items-center gap-x-5 gap-y-1 whitespace-nowrap text-sm lg:order-none lg:w-auto">
                        <NavLink to="/artworks" className={navLinkClass}>Artworks</NavLink>
                        <NavLink to="/auctions" className={navLinkClass}>Auctions</NavLink>
                        <NavLink to="/library" className={navLinkClass}>Library</NavLink>
                        <NavLink to="/metro" className={navLinkClass}>ArtMetro</NavLink>
                        {user?.role === 'artist' && (
                            <>
                                <NavLink to="/dashboard" end className={navLinkClass}>My works</NavLink>
                                <NavLink to="/dashboard/sales" className={navLinkClass}>My sales</NavLink>
                            </>
                        )}
                        {user?.role === 'buyer' && (
                            <NavLink to="/dashboard/profile" className={navLinkClass}>Sell your art</NavLink>
                        )}
                        {user?.role === 'admin' && (
                            <NavLink to="/admin" className={navLinkClass}>Administration</NavLink>
                        )}
                        {user && (
                            <>
                                <NavLink to="/offers" className={navLinkClass}>My offers</NavLink>
                                <NavLink to="/bids" className={navLinkClass}>My bids</NavLink>
                                <NavLink to="/wins" className={navLinkClass}>Won lots</NavLink>
                                <NavLink to="/gallery/consignments" className={navLinkClass}>Consignments</NavLink>
                                <NavLink to="/gallery/offers" className={navLinkClass}>Offers received</NavLink>
                            </>
                        )}
                    </nav>

                    <div className="flex items-center gap-3 text-sm shrink-0">
                        {user ? (
                            <>
                                <NavLink to="/account" title="My account" className={(link) => `${navLinkClass(link)} truncate max-w-[160px]`}>
                                    {user.name}
                                </NavLink>
                                <button
                                    onClick={handleLogout}
                                    className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
                                >
                                    Sign out
                                </button>
                            </>
                        ) : (
                            <NavLink
                                to="/login"
                                className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
                            >
                                Sign in
                            </NavLink>
                        )}
                    </div>
                </div>
            </header>

            {user?.email_verified_at === null && <ConfirmEmailNotice email={user.email} />}

            {failed && (
                <p role="alert" className="px-6 py-2 text-center text-sm text-red-600">
                    You are still signed in. Please try to sign out again.
                </p>
            )}

            <main className="mx-auto max-w-7xl px-6 py-8">
                {/* Pages ask who is signed in when they open, so they wait for the answer. */}
                {loading ? <div className="flex justify-center py-24"><Spinner size="lg" /></div> : <Outlet />}
            </main>

            <footer className="border-t border-[var(--color-border)] px-6 py-6 text-center text-xs text-[var(--color-text-faint)]">
                &copy; {new Date().getFullYear()} ARTeuCtion
            </footer>
        </div>
    );
}
