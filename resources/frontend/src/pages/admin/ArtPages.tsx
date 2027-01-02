import { Link } from 'react-router-dom';
import Action from '@/components/admin/Action';
import AdminList, { Facts } from '@/components/admin/AdminList';
import Status from '@/components/admin/Status';
import When from '@/components/admin/When';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { day, price, time, words } from '@/lib/format';

type Named = { id: number; name: string } | null;
type OfArtwork = { id: number; title: string; slug: string };
const LINK = 'underline underline-offset-2';
const artworkLink = ({ title, slug }: OfArtwork) => <Link to={`/artworks/${slug}`} className={LINK}>{title}</Link>;
const added = { head: 'Added', cell: (row: { created_at: string | null }) => <When at={row.created_at} /> };

type Artwork = OfArtwork & {
    status: string; medium: string; dimensions: string | null; year_created: number | null; description: string | null; is_original: boolean;
    created_at: string | null; artist: Named;
};

export function ArtworksPage() {
    return (
        <AdminList<Artwork> title="Artworks" url="/admin/artworks" search="Title or artist"
            filters={[{ param: 'status', label: 'Status', values: ['draft', 'listed', 'in_auction', 'sold', 'archived'] }]}
            columns={[
                { head: 'Title', cell: artworkLink },
                { head: 'Artist', cell: (row) => row.artist?.name },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Medium', cell: (row) => words(row.medium) },
                added,
            ]}
            details={(row) => <Facts items={{
                Number: row.id, Dimensions: row.dimensions, Year: row.year_created, Original: row.is_original ? 'Yes' : 'No', Description: row.description,
            }} />} />
    );
}

type Evidence = {
    id: number; type: string; issuer: string | null; issued_at: string | null; document_path: string | null; notes: string | null;
    verification_status: string; visibility: string; created_at: string | null; artwork: OfArtwork;
};

export function EvidencePage() {
    const review = (row: Evidence, status: string) => () => api.post(`/admin/artwork-evidence/${row.id}/review`, { status });
    const show = (row: Evidence, visibility: string) => () => api.patch(`/admin/artwork-evidence/${row.id}`, { visibility });
    return (
        <AdminList<Evidence> title="Evidence of artworks" url="/admin/artwork-evidence" search="Title of the artwork"
            filters={[
                { param: 'verification_status', label: 'Status', values: ['pending', 'verified', 'rejected'] },
                { param: 'type', label: 'Type', values: ['authenticity', 'provenance', 'condition', 'ownership', 'certificate', 'exhibition_history', 'restoration'] },
            ]}
            columns={[
                { head: 'Artwork', cell: (row) => artworkLink(row.artwork) },
                { head: 'Type', cell: (row) => words(row.type) },
                { head: 'Issuer', cell: (row) => row.issuer },
                { head: 'Status', cell: (row) => <Status value={row.verification_status} /> },
                { head: 'Visibility', cell: (row) => words(row.visibility) },
                added,
            ]}
            details={(row) => <Facts items={{ Number: row.id, Issued: row.issued_at && day(row.issued_at), Document: row.document_path, Notes: row.notes }} />}
            actions={(row) => {
                const about = `${words(row.type)} of ${row.artwork.title}`;
                if (row.verification_status === 'pending') return (
                    <>
                        <Action label="Verify" about={about} run={review(row, 'verified')} question="This cannot be taken back. Only the staff will see the evidence until you show it to everybody." />
                        <Action label="Reject" about={about} run={review(row, 'rejected')} question="This cannot be taken back. The artist can add new evidence." />
                    </>
                );
                if (row.visibility === 'public') return <Action label="Hide" about={about} run={show(row, 'restricted')} question="Only the staff will see this evidence." />;
                if (row.verification_status === 'verified' && row.visibility === 'restricted') return (
                    <Action label="Show to everybody" about={about} run={show(row, 'public')} question="Everybody will see that this evidence exists, its type, its issuer and its date. The document and the notes stay with the staff." />
                );
                return null;
            }} />
    );
}

type Lot = {
    id: number; status: string; sale_mode: string; currency: string; created_at: string | null; artwork: OfArtwork & { artist: Named }; gallery: Named; seller: Named;
    starting_bid_cents: number | null; reserve_price_cents: number | null; buy_now_price_cents: number | null; estimate_low_cents: number | null; estimate_high_cents: number | null;
    auction: { id: number; title: string } | null; unpaid: boolean;
    /** The transfer to a buyer who has the whole payment back. */
    to_return: number | null;
};
/** What the staff does next with a lot that the seller has submitted: the transition, the button and what it means. */
function nextStep({ status, sale_mode }: Lot): [string, string, string] | null {
    const [auction, direct] = [sale_mode === 'auction' || sale_mode === 'hybrid', sale_mode !== 'auction'];
    if (status === 'submitted') return ['verify', 'Start the check', 'The seller sees that the lot is being checked.'];
    if (status === 'verification') return ['approve', 'Approve', 'The lot is in order. Visitors do not see it yet.'];
    if (status === 'approved') return ['catalogue', 'Put in the catalogue', `Everybody will see the lot.${auction ? ' It can join an auction.' : ''}${direct ? ' Nobody can buy it before you put it on sale.' : ''}`];
    if (status === 'catalogued' && direct) return ['activate', 'Put on sale', 'From now on people can buy it at its price or make an offer.'];
    return null;
}

export function LotsPage() {
    return (
        <AdminList<Lot> title="Lots" url="/admin/lots" search="Artwork, artist or gallery"
            filters={[
                { param: 'status', label: 'Status', values: ['draft', 'submitted', 'verification', 'approved', 'catalogued', 'scheduled', 'active', 'sold', 'unsold', 'archived'] },
                { param: 'sale_mode', label: 'Sale', values: ['auction', 'sell_now', 'hybrid', 'gallery', 'private'] },
            ]}
            columns={[
                { head: 'Artwork', cell: (row) => artworkLink(row.artwork) },
                { head: 'Artist', cell: (row) => row.artwork.artist?.name },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Sale', cell: (row) => words(row.sale_mode) },
                { head: 'Auction', cell: (row) => row.auction && <Link to={`/admin/auctions/${row.auction.id}`} className={LINK}>{row.auction.title}</Link> },
                added,
            ]}
            details={(row) => {
                const money = (cents: number | null) => (cents ? price(cents, row.currency) : null);
                return <Facts items={{
                    Number: row.id, Seller: row.seller?.name, Gallery: row.gallery?.name, 'First bid from': money(row.starting_bid_cents), Reserve: money(row.reserve_price_cents),
                    'Buy now': money(row.buy_now_price_cents), Estimate: [money(row.estimate_low_cents), money(row.estimate_high_cents)].filter(Boolean).join(' to '),
                }} />;
            }}
            actions={(row) => {
                if (row.unpaid) return (
                    <Action label="End the unpaid sale" about={row.artwork.title} run={() => api.post(`/art-lots/${row.id}/end-unpaid-sale`)}
                        question="The buyer can no longer pay, and the work can be sold again. This cannot be undone." />
                );
                if (row.to_return !== null) return (
                    <Action label="The work came back" about={row.artwork.title} run={(reason) => api.post(`/ownership-transfers/${row.to_return}/return`, { reason })}
                        question="The buyer has the money back. Once the work is back as well, the seller owns it again and can sell it. This cannot be undone." note="What happened" />
                );
                const [step, label, question] = nextStep(row) ?? [];
                return step && <Action label={label!} about={row.artwork.title} question={question} run={() => api.post(`/art-lots/${row.id}/transitions/${step}`)} />;
            }} />
    );
}

type Auction = { id: number; title: string; slug: string; status: string; starts_at: string; ends_at: string; created_at: string | null; lots: number };

export function AuctionsPage() {
    return (
        <AdminList<Auction> title="Auctions" url="/admin/auctions" search="Title"
            beside={<Link to="/admin/auctions/new" className={LINK}>New auction</Link>}
            filters={[{ param: 'status', label: 'Status', values: ['draft', 'published', 'live', 'closed', 'canceled'] }]}
            columns={[
                { head: 'Title', cell: (row) => <Link to={`/admin/auctions/${row.id}`} className={LINK}>{row.title}</Link> },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Lots', cell: (row) => row.lots },
                { head: 'Starts', cell: (row) => <When at={row.starts_at} /> },
                { head: 'Ends', cell: (row) => <When at={row.ends_at} /> },
            ]} />
    );
}

type Consignment = {
    id: number; status: string; commission_bps: number; starts_at: string | null; ends_at: string | null; notes: string | null; created_at: string | null;
    artwork: OfArtwork; gallery: Named; owner: Named; consignor: Named;
};

export function ConsignmentsPage() {
    return (
        <AdminList<Consignment> title="Consignments" url="/admin/consignments" search="Artwork or gallery"
            filters={[{ param: 'status', label: 'Status', values: ['draft', 'active', 'expired', 'terminated', 'completed'] }]}
            columns={[
                { head: 'Artwork', cell: (row) => artworkLink(row.artwork) },
                { head: 'Gallery', cell: (row) => row.gallery?.name },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Commission', cell: (row) => `${row.commission_bps / 100}%` },
                added,
            ]}
            details={(row) => <Facts items={{
                Number: row.id, Owner: row.owner?.name, 'Handed over by': row.consignor?.name, From: row.starts_at && time(row.starts_at), To: row.ends_at && time(row.ends_at), Notes: row.notes,
            }} />}
            actions={(row) => row.status === 'draft' && (
                <Action label="Approve" about={row.artwork.title} question="The gallery can put the artwork up for sale from now on." run={() => api.post(`/consignments/${row.id}/approve`)} />
            )} />
    );
}

type Dispute = {
    id: number; type: string; status: string; description: string; resolution: string | null; resolved_at: string | null; created_at: string | null;
    opened_by: Named; assigned_to: Named; artwork: { title: string; slug: string } | null;
    art_lot_id: number | null; auction_item_id: number | null; sell_now_offer_id: number | null; ownership_transfer_id: number | null;
};

export function DisputesPage() {
    const { user } = useAuth();
    return (
        <AdminList<Dispute> title="Disputes" url="/admin/disputes" search="Opened by"
            filters={[{ param: 'status', label: 'Status', values: ['open', 'under_review', 'resolved', 'dismissed'] }]}
            columns={[
                { head: 'Type', cell: (row) => words(row.type) },
                { head: 'Artwork', cell: (row) => row.artwork && <Link to={`/artworks/${row.artwork.slug}`} className="underline underline-offset-2">{row.artwork.title}</Link> },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Opened by', cell: (row) => row.opened_by?.name },
                { head: 'Assigned to', cell: (row) => row.assigned_to?.name },
                added,
            ]}
            details={(row) => <Facts items={{
                Number: row.id, Description: row.description, Lot: row.art_lot_id, 'Lot in an auction': row.auction_item_id, Offer: row.sell_now_offer_id,
                'Change of owner': row.ownership_transfer_id, Resolution: row.resolution, Finished: row.resolved_at && time(row.resolved_at),
            }} />}
            actions={(row) => {
                if (row.status !== 'open' && row.status !== 'under_review') return null;
                const about = `Dispute ${row.id}`;
                const finish = (outcome: string) => (resolution: string) => api.post(`/disputes/${row.id}/resolve`, { outcome, resolution });
                return (
                    <>
                        {row.assigned_to?.id !== user?.id && <Action label="Assign to me" about={about} run={() => api.post(`/disputes/${row.id}/assign`, { user_id: user?.id })} />}
                        <Action label="Resolve" about={about} note="What was decided (the person who reported it gets this by e-mail)" run={finish('resolved')} />
                        <Action label="Dismiss" about={about} note="Why it is dismissed (the person who reported it gets this by e-mail)" run={finish('dismissed')} />
                    </>
                );
            }} />
    );
}
