import { useState, type FormEvent } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { login } from '@/lib/auth';
import { isStatus } from '@/lib/session';
import { useAuth } from '@/context/AuthContext';
import { Button, Input } from '@/components/ui';
import { useDocTitle } from '@/lib/useDocTitle';

export default function LoginPage() {
    useDocTitle('Sign in');
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const navigate = useNavigate();
    const { refresh } = useAuth();
    const queryClient = useQueryClient();

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        setError('');
        setLoading(true);
        try {
            await login(email, password);
            queryClient.clear(); // somebody else may have been signed in here before
            await refresh();
            navigate('/');
        } catch (err) {
            setError(isStatus(err, 400, 401, 422) ? 'Invalid credentials. Please try again.' : 'Could not sign in. Please try again later.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="max-w-sm mx-auto py-16">
            <h1 className="text-2xl font-semibold mb-6 text-center">Sign in</h1>

            <form onSubmit={handleSubmit} className="space-y-4">
                <Input
                    label="Email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                />
                <Input
                    label="Password"
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                />

                {error && <p className="text-sm text-red-600">{error}</p>}

                <Button type="submit" loading={loading} className="w-full">
                    Sign in
                </Button>
            </form>

            <p className="mt-4 text-center text-sm">
                <Link to="/forgot-password" className="text-[var(--color-accent)] hover:underline">
                    Forgot your password?
                </Link>
            </p>
            <p className="mt-6 text-center text-sm text-[var(--color-text-muted)]">
                Don&apos;t have an account?{' '}
                <Link to="/register" className="text-[var(--color-accent)] hover:underline">
                    Register
                </Link>
            </p>
        </div>
    );
}
