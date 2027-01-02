import { useState, type FormEvent } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { register } from '@/lib/auth';
import { errorMessage } from '@/lib/errors';
import { useAuth } from '@/context/AuthContext';
import { Button, Input } from '@/components/ui';
import { useDocTitle } from '@/lib/useDocTitle';

export default function RegisterPage() {
    useDocTitle('Create an account');
    const [form, setForm] = useState({ name: '', email: '', password: '' });
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const navigate = useNavigate();
    const { refresh } = useAuth();
    const queryClient = useQueryClient();

    const field = (key: keyof typeof form) => ({
        value: form[key],
        onChange: (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value })),
    });

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        setError('');
        setLoading(true);
        try {
            await register(form.name, form.email, form.password);
            queryClient.clear(); // somebody else may have been signed in here before
            await refresh();
            navigate('/'); // the layout asks new users to confirm their address
        } catch (err) {
            setError(errorMessage(err, 'Could not create the account. Please try again later.'));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="max-w-sm mx-auto py-16">
            <h1 className="text-2xl font-semibold mb-6 text-center">Create an account</h1>

            <form onSubmit={handleSubmit} className="space-y-4">
                <Input label="Name" type="text" required maxLength={255} autoComplete="name" {...field('name')} />
                <Input label="Email" type="email" required maxLength={255} autoComplete="email" {...field('email')} />
                <Input
                    label="Password (at least 8 characters)"
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    {...field('password')}
                />

                {error && <p role="alert" className="text-sm text-red-600">{error}</p>}

                <Button type="submit" loading={loading} className="w-full">
                    Create account
                </Button>
            </form>

            <p className="mt-6 text-center text-sm text-[var(--color-text-muted)]">
                Already have an account?{' '}
                <Link to="/login" className="text-[var(--color-accent)] hover:underline">
                    Sign in
                </Link>
            </p>
        </div>
    );
}
