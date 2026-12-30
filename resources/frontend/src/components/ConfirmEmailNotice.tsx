import { useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';

/** Reminds a user whose address is not confirmed. Nothing is blocked meanwhile. */
export default function ConfirmEmailNotice({ email }: { email: string }) {
    const send = useMutation({ mutationFn: () => api.post('/auth/send-verification-email') });

    return (
        <div role="status" className="border-b border-[var(--color-border)] bg-[var(--color-bg-subtle)] px-6 py-2 text-center text-sm">
            {send.isSuccess ? (
                <>We sent a new link to {email}.</>
            ) : (
                <>
                    Please confirm your address {email}: open the link in our e-mail, or{' '}
                    <button
                        onClick={() => send.mutate()}
                        disabled={send.isPending}
                        className="text-[var(--color-accent)] hover:underline disabled:opacity-50"
                    >
                        send a new link
                    </button>
                    .
                </>
            )}
            {send.isError && (
                <span className="ml-2 text-red-600">{errorMessage(send.error, 'The link could not be sent. Please try again later.')}</span>
            )}
        </div>
    );
}
