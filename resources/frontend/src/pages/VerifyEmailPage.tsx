import { useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { isStatus } from '@/lib/session';
import { useAuth } from '@/context/AuthContext';
import { Spinner } from '@/components/ui';
import { useDocTitle } from '@/lib/useDocTitle';

/** Opened from the link in the confirmation e-mail. */
export default function VerifyEmailPage() {
    useDocTitle('Confirm your e-mail address');
    const token = useSearchParams()[0].get('token');
    const { user, refresh } = useAuth();

    // Confirming twice is harmless, so this can be a query and needs no click.
    const { isSuccess, isError, error } = useQuery({
        queryKey: ['verify-email', token],
        queryFn: async () => (await api.post('/auth/verify-email', { token })).data,
        enabled: !!token,
        retry: false,
        staleTime: Infinity,
    });

    useEffect(() => {
        if (isSuccess) void refresh(); // takes the reminder away
        // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh is a new function on every render
    }, [isSuccess]);

    return (
        <div className="max-w-sm mx-auto py-16 text-center">
            <h1 className="text-2xl font-semibold mb-4">Confirm your e-mail address</h1>
            {isSuccess ? (
                <p role="status">Thank you. Your address is confirmed.</p>
            ) : !token || isError ? (
                <p role="alert" className="text-red-600">
                    {!token || isStatus(error, 400)
                        ? `${errorMessage(error, 'This link does not work.')} You can ask for a new one when you are signed in.`
                        : 'The address could not be confirmed right now. Please reload the page in a moment.'}
                </p>
            ) : (
                <Spinner size="lg" />
            )}
            <Link to={user ? '/' : '/login'} className="mt-6 inline-block text-sm text-[var(--color-accent)] hover:underline">
                {user ? 'Continue' : 'Sign in'}
            </Link>
        </div>
    );
}
