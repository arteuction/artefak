import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AuthUser } from '@/lib/auth';
import { getAuthUser } from '@/lib/auth';
import { hasSession, onSessionChange } from '@/lib/session';
import { startOver } from '@/lib/start-over';

type AuthContextValue = {
    user: AuthUser | null;
    loading: boolean;
    refresh: () => Promise<void>;
};

export const AuthContext = createContext<AuthContextValue>({
    user: null,
    loading: true,
    refresh: async () => {},
});

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<AuthUser | null>(null);
    const [loading, setLoading] = useState(true);

    const refresh = async () => {
        const u = await getAuthUser();
        setUser(u);
    };

    useEffect(() => {
        let stopped = false;
        void (async () => {
            for (let attempt = 0; !stopped; attempt++) {
                const found = await getAuthUser();
                if (stopped) return;
                if (found || !hasSession()) {
                    setUser(found);
                    break;
                }
                // Signed in, but the API does not answer. Show the pages after a while, and keep asking.
                if (attempt === 2) setLoading(false);
                await new Promise((resolve) => setTimeout(resolve, Math.min(2 ** attempt, 30) * 1000));
            }
            setLoading(false);
        })();
        return () => { stopped = true; };
    }, []);

    // Nothing of the previous user may stay on the screen or in memory.
    const signedIn = user !== null;
    useEffect(() => onSessionChange((refused) => { if (signedIn || !refused) startOver(); }), [signedIn]);

    return (
        <AuthContext.Provider value={{ user, loading, refresh }}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    return useContext(AuthContext);
}
