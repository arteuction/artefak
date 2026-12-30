import { Link } from 'react-router-dom';
import Action from '@/components/admin/Action';
import AdminList, { Facts } from '@/components/admin/AdminList';
import Status from '@/components/admin/Status';
import When from '@/components/admin/When';
import WebLink from '@/components/WebLink';
import { api } from '@/lib/api';
import { time } from '@/lib/format';

interface Application {
    id: number; status: string; version: number; portfolio_url: string | null; motivation: string | null; review_note: string | null; reviewed_at: string | null; created_at: string | null;
    artist_profile: {
        display_name: string; slug: string; status: string; bio: string | null; website: string | null; instagram_handle: string | null;
        user: { id: number; name: string; email: string; role: string; email_verified_at: string | null };
    };
}

/** People who want to sell their art here. */
export default function ApplicationsPage() {
    return (
        <AdminList<Application> title="Applications" url="/artist-applications" search="Name or e-mail"
            filters={[{ param: 'status', label: 'Status', values: ['submitted', 'under_review', 'approved', 'rejected'] }]}
            columns={[
                { head: 'Artist', cell: ({ artist_profile: artist }) => (artist.status === 'approved' ? <Link to={`/artists/${encodeURIComponent(artist.slug)}`} className="underline underline-offset-2">{artist.display_name}</Link> : artist.display_name) },
                { head: 'Account', cell: ({ artist_profile: { user } }) => user.name },
                { head: 'Sent', cell: (row) => <When at={row.created_at} /> },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
            ]}
            details={({ artist_profile: artist, ...row }) => (
                <Facts items={{
                    Number: row.id, 'E-mail': `${artist.user.email}${artist.user.email_verified_at ? '' : ' (not confirmed)'}`, Attempt: row.version > 1 && row.version,
                    'About the work': row.motivation, Pictures: row.portfolio_url && <WebLink to={row.portfolio_url} />,
                    'About the artist': artist.bio, Website: artist.website && <WebLink to={artist.website} />,
                    Instagram: artist.instagram_handle && <WebLink to={`https://instagram.com/${encodeURIComponent(artist.instagram_handle)}`} />,
                    Decided: row.reviewed_at && time(row.reviewed_at), Note: row.review_note,
                }} />
            )}
            actions={(row) => {
                if (!['submitted', 'under_review'].includes(row.status)) return null;
                const about = row.artist_profile.display_name;
                const decide = (step: string) => (note: string) => api.post(`/artist-applications/${row.id}/${step}`, note ? { note } : {});
                return (
                    <>
                        <Action label="Approve" about={about} run={decide('approve')}
                            question={`Everybody will see the profile. ${row.artist_profile.user.role === 'buyer' ? `${row.artist_profile.user.name} becomes an artist, and can add works and sell them.` : 'The role of the account stays as it is.'} We tell them by e-mail.`} />
                        <Action label="Reject" about={about} note="The reason, which the artist will read" run={decide('reject')} />
                    </>
                );
            }} />
    );
}
