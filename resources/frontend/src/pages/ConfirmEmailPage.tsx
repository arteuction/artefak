import { Link, useLocation } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { Button, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { confirmEmailChange } from '@/lib/auth';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';

/**
 * Opened from the link that was sent to a new address. The code is behind the `#`, so it never reaches the log of
 * a server. It needs a click: some mail programs open every link before the person does. And it needs the
 * sign-in: after a typing mistake the link is in the mailbox of somebody else.
 */
export default function ConfirmEmailPage() {
    useDocTitle('New e-mail address');
    const { hash } = useLocation();
    return <Confirm key={hash} token={new URLSearchParams(hash.slice(1)).get('token')} />;
}

function Confirm({ token }: { token: string | null }) {
    const { user, loading, refresh } = useAuth();
    const confirm = useMutation({ networkMode: 'always', mutationFn: async () => { await confirmEmailChange(token!); await refresh(); } });
    return (
        <div className="mx-auto max-w-sm py-16 text-center">
            <h1 className="mb-6 text-2xl font-semibold">New e-mail address</h1>
            {confirm.isSuccess ? (
                <p role="status">Your new address is confirmed. Sign in with it from now on.</p>
            ) : !token ? (
                <p role="alert" className="text-red-600">This link is not complete. Please open it from the e-mail again.</p>
            ) : loading ? (
                <Spinner size="lg" />
            ) : !user ? (
                <p>Please sign in with your old address first. Then open the link in the e-mail again.</p>
            ) : (
                <>
                    <p className="mb-4">Do you want to use this address for the ARTeuCtion account of {user.name}?</p>
                    {confirm.isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(confirm.error, 'No answer from the server. Please try again.')}</p>}
                    <Button onClick={() => confirm.mutate()} loading={confirm.isPending}>Use this address</Button>
                </>
            )}
            <Link to={user ? '/account' : '/login'} className="mt-6 block text-sm text-[var(--color-accent)] hover:underline">{user ? 'My account' : 'Sign in'}</Link>
        </div>
    );
}
