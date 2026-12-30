import { useState } from 'react';
import Action from '@/components/admin/Action';
import AdminList, { Facts } from '@/components/admin/AdminList';
import When from '@/components/admin/When';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { time, words } from '@/lib/format';

type User = { id: number; name: string; email: string; role: string; email_verified_at: string | null; created_at: string | null };
const ROLES = ['buyer', 'artist', 'curator', 'operator', 'admin'];

function RoleChange({ user }: { user: User }) {
    const [role, setRole] = useState(user.role);
    return (
        <div className="mt-4 flex flex-wrap items-end gap-3">
            <label className="text-xs text-[var(--color-text-muted)]">
                <span className="mb-1 block">New role</span>
                <select value={role} onChange={(event) => setRole(event.target.value)}
                    className="rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1.5 text-sm">
                    {ROLES.map((value) => <option key={value} value={value}>{words(value)}</option>)}
                </select>
            </label>
            <Action key={role} label="Change role" about={user.name} disabled={role === user.role}
                question={`${user.name} is now "${words(user.role)}" and becomes "${words(role)}". ${role === 'admin' ? 'An administrator can change everything here, also the roles of others.' : 'It counts at once.'}`}
                run={() => api.patch(`/admin/users/${user.id}`, { role, current_role: user.role })} />
        </div>
    );
}

export default function UsersPage() {
    const { user: me } = useAuth();
    return (
        <AdminList<User> title="Users" url="/admin/users" search="Name or e-mail"
            filters={[{ param: 'role', label: 'Role', values: ROLES }]}
            columns={[
                { head: 'Name', cell: (user) => user.name },
                { head: 'E-mail', cell: (user) => <span className="whitespace-nowrap">{user.email}</span> },
                { head: 'Role', cell: (user) => words(user.role) },
                { head: 'Since', cell: (user) => <When at={user.created_at} /> },
            ]}
            details={(user) => (
                <>
                    <Facts items={{ Number: user.id, 'E-mail confirmed': user.email_verified_at ? time(user.email_verified_at) : 'No' }} />
                    {user.id === me?.id
                        ? <p className="mt-4 text-sm text-[var(--color-text-muted)]">Nobody can change their own role.</p>
                        : <RoleChange key={user.role} user={user} />}
                </>
            )} />
    );
}
