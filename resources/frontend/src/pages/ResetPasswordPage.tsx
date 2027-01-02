import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { resetPassword } from '@/lib/auth';
import { errorMessage } from '@/lib/errors';
import { isStatus } from '@/lib/session';
import { useDocTitle } from '@/lib/useDocTitle';
import { useAuth } from '@/context/AuthContext';
import { Button, Input } from '@/components/ui';

const LINK = 'text-[var(--color-accent)] hover:underline';

/** Opened from the link in the e-mail. The code is behind the `#`, so it never reaches the log of a server. */
export default function ResetPasswordPage() {
    useDocTitle('New password');
    const { hash } = useLocation();
    return <NewPassword key={hash} />; // the next link in the same tab starts from the beginning
}

function NewPassword() {
    const { hash, state } = useLocation();
    const navigate = useNavigate();
    const token = new URLSearchParams(hash.slice(1)).get('token');
    // Kept with the entry in the history, so it survives a reload and does not apply to the next link in this tab.
    const done = (state as { done?: boolean } | null)?.done === true;
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const { refresh } = useAuth();
    const queryClient = useQueryClient();

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        if (!token) return;
        setError('');
        setLoading(true);
        try {
            await resetPassword(token, password);
            // The used code leaves the address. Whoever went to another page meanwhile stays there.
            if (window.location.hash === hash) navigate('/reset-password', { replace: true, state: { done: true } });
            queryClient.clear(); // whoever was signed in here is signed out now
            await refresh();
        } catch (err) {
            setError(isStatus(err, 429) ? 'Too many attempts. Please wait a minute.' : errorMessage(err, 'The password could not be changed. Please try again later.'));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="max-w-sm mx-auto py-16">
            <h1 className="text-2xl font-semibold mb-6 text-center">New password</h1>

            {done ? (
                <div className="space-y-4 text-center">
                    <p role="status">Your password is changed, and every device was signed out.</p>
                    <Link to="/login" className={LINK}>Sign in with the new password</Link>
                </div>
            ) : !token ? (
                <p role="alert" className="text-center text-red-600">This link is not complete. Please open it from the e-mail again.</p>
            ) : (
                <form onSubmit={handleSubmit} className="space-y-4">
                    <Input
                        label="New password (at least 8 characters)"
                        type="password"
                        required
                        minLength={8}
                        autoComplete="new-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                    />
                    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
                    <Button type="submit" loading={loading} className="w-full">Change the password</Button>
                </form>
            )}

            {!done && (
                <p className="mt-6 text-center text-sm">
                    <Link to="/forgot-password" className={LINK}>Ask for a new link</Link>
                </p>
            )}
        </div>
    );
}
