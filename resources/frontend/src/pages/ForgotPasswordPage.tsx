import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { requestPasswordReset } from '@/lib/auth';
import { errorMessage } from '@/lib/errors';
import { isStatus } from '@/lib/session';
import { useDocTitle } from '@/lib/useDocTitle';
import { Button, Input } from '@/components/ui';

export default function ForgotPasswordPage() {
    useDocTitle('Forgotten password');
    const [email, setEmail] = useState('');
    const [sent, setSent] = useState(false);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        setError('');
        setLoading(true);
        try {
            await requestPasswordReset(email.trim());
            setSent(true);
        } catch (err) {
            setError(isStatus(err, 429) ? 'Too many attempts. Please wait a minute.' : errorMessage(err, 'The link could not be sent. Please try again later.'));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="max-w-sm mx-auto py-16">
            <h1 className="text-2xl font-semibold mb-6 text-center">Forgotten password</h1>

            {sent ? (
                <div role="status" className="space-y-3 text-sm">
                    {/* The API does not tell whether there is an account, so neither does this page. */}
                    <p>If there is an account for {email.trim()}, a link is on its way to that address. It works for one hour.</p>
                    <p>
                        Nothing after a few minutes? Look in the spam folder, or{' '}
                        <button type="button" className="text-[var(--color-accent)] hover:underline" onClick={() => setSent(false)}>ask again</button>.
                    </p>
                </div>
            ) : (
                <form onSubmit={handleSubmit} className="space-y-4">
                    <p className="text-sm text-[var(--color-text-muted)]">We send you a link, and you choose a new password with it.</p>
                    <Input label="Email" type="email" required maxLength={255} autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
                    <Button type="submit" loading={loading} className="w-full">Send the link</Button>
                </form>
            )}

            <p className="mt-6 text-center text-sm">
                <Link to="/login" className="text-[var(--color-accent)] hover:underline">Back to sign in</Link>
            </p>
        </div>
    );
}
