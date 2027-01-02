import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import Action from '@/components/admin/Action';
import AdminList from '@/components/admin/AdminList';
import { LIVE } from '@/components/admin/live';
import RecordForm, { Pick, type RecordField } from '@/components/admin/RecordForm';
import SmallForm, { FIELD, Refusal, personWith } from '@/components/admin/SmallForm';
import Status from '@/components/admin/Status';
import { Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { day, words } from '@/lib/format';
import { saveFile } from '@/lib/save-file';
import { useDocTitle } from '@/lib/useDocTitle';
import { WEEK } from '@/lib/week';

type Named = { id: number; name: string };
type Values = Record<string, unknown>;
const LINK = 'underline underline-offset-2';
const MUTED = 'text-sm text-[var(--color-text-muted)]';
const GALLERY_TYPES = ['private', 'public', 'institutional', 'online'] as const;
const VENUE_TYPES = ['private', 'state', 'commercial', 'metro'] as const;
const ROLES = ['owner', 'finance', 'curator', 'sales'] as const;

const DAYS = Object.keys(WEEK);
/** The form has a field for each day, the server wants all days together. */
function withHours(values: Values, before: Values = {}): Values {
    const days = Object.entries(values).filter(([name]) => name in WEEK);
    const rest = Object.fromEntries(Object.entries(values).filter(([name]) => !(name in WEEK)));
    return days.length === 0 ? rest : { ...rest, opening_hours: Object.fromEntries(DAYS.map((name) => [name, name in values ? values[name] : before[name] ?? null])) };
}

const VENUE: RecordField = { name: 'venue_id', label: 'Venue', kind: 'pick', from: '/admin/venues' };
const GALLERY_FIELDS: RecordField[] = [
    { name: 'name', label: 'Name', required: true, max: 200 }, { name: 'type', label: 'Kind', kind: 'choice', values: GALLERY_TYPES }, { name: 'status', label: 'Status', kind: 'choice', values: ['active', 'inactive'] }, VENUE,
    { name: 'website', label: 'Website', kind: 'url', max: 255 }, { name: 'contact_email', label: 'E-mail that everybody sees', kind: 'email', max: 200 },
    { name: 'legal_name', label: 'Name of the company', max: 200 }, { name: 'eik', label: 'Company number (EIK)', max: 20 },
];
const VENUE_FIELDS: RecordField[] = [
    { name: 'name', label: 'Name', required: true, max: 200 }, { name: 'type', label: 'Kind', kind: 'choice', values: VENUE_TYPES }, { name: 'geo_locality_id', label: 'Town or village', kind: 'pick', from: '/admin/localities', required: true },
    { name: 'address', label: 'Address', max: 255 }, { name: 'latitude', label: 'Latitude, for the map', kind: 'number', min: -90, max: 90 }, { name: 'longitude', label: 'Longitude, for the map', kind: 'number', min: -180, max: 180 },
    { name: 'phone', label: 'Phone', max: 30 }, { name: 'email', label: 'E-mail', kind: 'email', max: 120 }, { name: 'website', label: 'Website', kind: 'url', max: 255 }, { name: 'description', label: 'Description', kind: 'area', max: 5000 },
    ...DAYS.map((name): RecordField => ({ name, label: `Open on ${WEEK[name]}, for example 10:00-18:00`, max: 60 })),
];
const SHOW_FIELDS: RecordField[] = [
    { name: 'title', label: 'Title', required: true, max: 200 }, { name: 'starts_at', label: 'First day', kind: 'day', required: true }, { name: 'ends_at', label: 'Last day', kind: 'day', required: true },
    { name: 'description', label: 'Description', kind: 'area', max: 5000 },
];
const ROUTE_FIELDS: RecordField[] = [
    { name: 'title', label: 'Title', required: true, max: 200 }, { name: 'difficulty', label: 'How hard it is', kind: 'choice', values: ['easy', 'moderate', 'challenging'] },
    { name: 'walking_distance_km', label: 'Walking distance in km', kind: 'number', min: 0, max: 999 }, { name: 'accessible', label: 'Possible with a wheelchair', kind: 'check' }, { name: 'description', label: 'Description', kind: 'area', max: 5000 },
];

/** Some answers have the record in `data`, others are the record. */
const idOf = (answer: unknown) => { const { data } = answer as { data: { id?: number; data?: { id: number } } }; return data.id ?? data.data?.id; };

function NewRecord({ title, list, url, fields, shape = (values) => values }: { title: string; list: string; url: string; fields: RecordField[]; shape?: (values: Values) => Values }) {
    useDocTitle(title);
    const navigate = useNavigate();
    return (
        <div>
            <Link to={list} className={MUTED}>← Back to the list</Link>
            <h1 className="mb-6 mt-2 text-3xl font-semibold">{title}</h1>
            <RecordForm name={title} fields={fields} send={(values) => api.post(url, shape(values))} onSaved={(answer) => navigate(`${list}/${idOf(answer)}`, { replace: true })} />
        </div>
    );
}
export const NewGalleryPage = () => <NewRecord title="New gallery" list="/admin/galleries" url="/galleries" fields={GALLERY_FIELDS} />;
export const NewVenuePage = () => <NewRecord title="New venue" list="/admin/venues" url="/venues" fields={VENUE_FIELDS} shape={withHours} />;
export const NewExhibitionPage = () => <NewRecord title="New exhibition" list="/admin/exhibitions" url="/exhibitions" fields={[{ ...VENUE, required: true }, ...SHOW_FIELDS]} />;
export const NewRoutePage = () => <NewRecord title="New city route" list="/admin/routes" url="/admin/artmetro/routes" fields={ROUTE_FIELDS} />;

/** The record of this page. The name is the one in the address. */
function useRecord<T>(url: string) {
    const { id } = useParams<{ id: string }>();
    return useQuery({ queryKey: ['admin', url, id], queryFn: async () => (await api.get<{ data: T }>(`${url}/${id}`)).data.data, ...LIVE });
}

interface FrameProps { title?: string; list: string; error: unknown; facts?: ReactNode; status?: string; actions?: ReactNode; form?: (done: () => void) => ReactNode; children?: ReactNode }
/** One record: its name, what can be done with it, and a form that opens on demand. */
function Frame({ title, list, error, facts, status, actions, form, children }: FrameProps) {
    useDocTitle(title ?? 'Administration');
    const [editing, setEditing] = useState(false);
    const button = useRef<HTMLDivElement>(null);
    const fields = useRef<HTMLDivElement>(null);
    const opened = useRef(false);
    // Whoever uses the keyboard or a screen reader follows into the form, and afterwards back to the button.
    useEffect(() => {
        if (editing) fields.current?.focus();
        else if (opened.current) button.current?.querySelector('button')?.focus();
        opened.current = editing;
    }, [editing]);
    if (title === undefined) return error ? <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'This page could not be loaded. Please try again.')}</p> : <Spinner />;
    return (
        <div>
            <Link to={list} className={MUTED}>← Back to the list</Link>
            <div className="mb-2 mt-2 flex flex-wrap items-center gap-3"><h1 className="text-3xl font-semibold">{title}</h1>{status && <Status value={status} />}</div>
            <p className={`mb-4 ${MUTED}`}>{facts}</p>
            {error != null && <p role="alert" className="mb-4 text-sm text-red-600">This could not be read again, so it may be out of date.</p>}
            <div className="mb-6 flex flex-wrap items-start gap-3">{actions}{!editing && <div ref={button}><Button size="sm" variant="secondary" onClick={() => setEditing(true)}>Change</Button></div>}</div>
            {editing && <div ref={fields} tabIndex={-1} className="focus:outline-none">{form?.(() => setEditing(false))}<Button size="sm" variant="ghost" className="mt-2" onClick={() => setEditing(false)}>Cancel</Button></div>}
            {children}
        </div>
    );
}
const Section = ({ title, children }: { title: string; children: ReactNode }) => <section aria-label={title} className="mt-10"><h2 className="mb-3 text-xl font-semibold">{title}</h2>{children}</section>;
const add = (to: string, label: string) => <Link to={to} className={`text-sm ${LINK}`}>{label}</Link>;
const venueLink = (venue: Named | null) => venue && <Link to={`/admin/venues/${venue.id}`} className={LINK}>{venue.name}</Link>;

type GalleryRow = Named & { slug: string; type: string; status: string; venue: Named | null; staff: number };
export function GalleriesPage() {
    return (
        <AdminList<GalleryRow> title="Galleries" url="/admin/galleries" search="Name, company or EIK" beside={add('/admin/galleries/new', 'New gallery')}
            filters={[{ param: 'status', label: 'Status', values: ['active', 'inactive', 'suspended'] }, { param: 'type', label: 'Kind', values: [...GALLERY_TYPES] }]}
            columns={[
                { head: 'Name', cell: (row) => <Link to={`/admin/galleries/${row.id}`} className={LINK}>{row.name}</Link> }, { head: 'Kind', cell: (row) => words(row.type) },
                { head: 'Status', cell: (row) => <Status value={row.status} /> }, { head: 'Venue', cell: (row) => venueLink(row.venue) }, { head: 'Roles given', cell: (row) => row.staff },
            ]} />
    );
}

type Member = { id: number; user_id: number; role: string; name: string; email: string };
export function GalleryPage() {
    const { data: gallery, error } = useRecord<Values & { id: number; name: string; type: string; status: string; venue: Named | null; staff: Member[] }>('/admin/galleries');
    const roles = (now?: string) => (
        <label className="text-xs text-[var(--color-text-muted)]"><span className="mb-1 block">Role</span>
            <select name="role" defaultValue={now} className={FIELD}>{[...(now && !ROLES.some((role) => role === now) ? [now] : []), ...ROLES].map((role) => <option key={role} value={role}>{words(role)}</option>)}</select>
        </label>
    );
    return (
        <Frame title={gallery?.name} list="/admin/galleries" error={error} status={gallery?.status} facts={gallery && <>{words(gallery.type)} gallery. {gallery.venue ? <>At {venueLink(gallery.venue)}.</> : 'Without a venue.'}</>}
            form={(done) => gallery && <RecordForm name="Change the gallery" fields={GALLERY_FIELDS} before={gallery} picked={{ venue_id: gallery.venue }} send={(values) => api.patch(`/galleries/${gallery.id}`, values)} onSaved={done} />}>
            {gallery && (
                <Section title="Staff">
                    {!gallery.staff.some(({ role }) => role === 'owner') && <p className="mb-4 max-w-2xl rounded-[var(--radius-sm)] bg-amber-50 px-4 py-3 text-sm text-amber-800">This gallery has no owner, so nobody but us can change its staff.</p>}
                    <ul className="mb-6 space-y-4 text-sm">
                        {gallery.staff.map((member) => (
                            <li key={member.id} className="flex flex-wrap items-end gap-4">
                                <span className="py-2">{member.name}, {member.email}: {words(member.role)}</span>
                                <SmallForm name={`Role of ${member.name}, now ${member.role}`} button="Change the role" fields={[]} run={({ role }) => api.patch(`/galleries/${gallery.id}/staff/${member.id}`, { role })}>{roles(member.role)}</SmallForm>
                                <Action label="Remove" about={member.name} question="The person loses every role in this gallery." run={() => api.delete(`/galleries/${gallery.id}/staff/${member.user_id}`)} />
                            </li>
                        ))}
                    </ul>
                    <SmallForm name="Add a person" button="Add" fields={[{ name: 'email', label: 'E-mail', type: 'email', required: true }]}
                        run={async ({ email, role }) => api.post(`/galleries/${gallery.id}/staff`, { user_id: await personWith(email), role })}>{roles()}</SmallForm>
                </Section>
            )}
        </Frame>
    );
}

type Venue = Values & Named & { slug: string; type: string; is_active: boolean; address: string | null; locality: Named; opening_hours: Values | null };
export function VenuesPage() {
    return (
        <AdminList<Venue> title="Venues" url="/admin/venues" search="Name or town" beside={add('/admin/venues/new', 'New venue')} filters={[{ param: 'type', label: 'Kind', values: [...VENUE_TYPES] }]}
            columns={[
                { head: 'Name', cell: (row) => <Link to={`/admin/venues/${row.id}`} className={LINK}>{row.name}</Link> }, { head: 'Kind', cell: (row) => words(row.type) }, { head: 'Town', cell: (row) => row.locality.name },
                { head: 'Address', cell: (row) => row.address }, { head: 'Open', cell: (row) => (row.is_active ? 'Yes' : 'No') },
            ]} />
    );
}
export function VenuePage() {
    const { data: venue, error } = useRecord<Venue>('/admin/venues');
    const change = (values: Values) => api.patch(`/venues/${venue?.id}`, values);
    return (
        <Frame title={venue?.name} list="/admin/venues" error={error} status={venue && (venue.is_active ? 'active' : 'inactive')}
            facts={venue && <>{venue.locality.name}. <Link to={`/metro/${venue.slug}`} className={LINK}>As visitors see it</Link>. <Link to={`/admin/exhibitions?venue_id=${venue.id}`} className={LINK}>Its exhibitions</Link></>}
            actions={venue && (venue.is_active
                ? <Action label="Close" about={venue.name} question="It disappears from the map." run={() => change({ is_active: false })} />
                : <Action label="Open" about={venue.name} run={() => change({ is_active: true })} />)}
            form={(done) => venue && <RecordForm name="Change the venue" fields={VENUE_FIELDS} before={{ ...venue, ...Object.fromEntries(DAYS.map((name) => [name, venue.opening_hours?.[name] ?? null])) }} picked={{ geo_locality_id: venue.locality }} send={(values) => change(withHours(values, venue.opening_hours ?? {}))} onSaved={done} />} />
    );
}

type ShowRow = { id: number; title: string; starts_at: string; ends_at: string; is_active: boolean; venue: Named; labels: number };
export function ExhibitionsPage() {
    return (
        <AdminList<ShowRow> title="Exhibitions" url="/admin/exhibitions" search="Title or venue" only={{ venue_id: 'Venue number' }} beside={add('/admin/exhibitions/new', 'New exhibition')}
            columns={[
                { head: 'Title', cell: (row) => <Link to={`/admin/exhibitions/${row.id}`} className={LINK}>{row.title}</Link> }, { head: 'Venue', cell: (row) => venueLink(row.venue) },
                { head: 'Days', cell: (row) => `${day(row.starts_at)} to ${day(row.ends_at)}` }, { head: 'Shown', cell: (row) => (row.is_active ? 'Yes' : 'No') }, { head: 'Labels', cell: (row) => row.labels },
            ]} />
    );
}

type Label = { id: number; title: string; description: string | null; sort_order: number; is_active: boolean; address: string; artwork: { id: number; title: string; slug: string; status: string; artist: Named } | null };
export function ExhibitionPage() {
    const { data: show, error } = useRecord<Values & { id: number; title: string; starts_at: string; ends_at: string; is_active: boolean; venue: Named; labels: Label[] }>('/admin/exhibitions');
    const change = (values: Values) => api.patch(`/exhibitions/${show?.id}`, values);
    const download = async ({ id }: Label) => {
        const { data } = await api.get<{ svg: string }>(`/admin/labels/${id}/code`);
        saveFile(new Blob([data.svg], { type: 'image/svg+xml' }), `label-${id}.svg`);
    };
    return (
        <Frame title={show?.title} list="/admin/exhibitions" error={error} status={show && (show.is_active ? 'active' : 'inactive')} facts={show && <>{venueLink(show.venue)}, {day(show.starts_at)} to {day(show.ends_at)}.</>}
            actions={show && (show.is_active
                ? <Action label="Hide" about={show.title} question="Visitors do not see its works at the venue any more." run={() => change({ is_active: false })} />
                : <Action label="Show to visitors" about={show.title} run={() => change({ is_active: true })} />)}
            form={(done) => show && <RecordForm name="Change the exhibition" fields={SHOW_FIELDS} before={show} send={change} onSaved={done} />}>
            {show && (
                <Section title="Labels">
                    <p className={`mb-4 max-w-2xl ${MUTED}`}>Each label stands next to a work. Its QR code opens the page of the work, and stays the same when you change the label.</p>
                    <ul className="mb-6 space-y-3 text-sm">
                        {show.labels.map((label) => (
                            <li key={label.id} className="flex flex-wrap items-center gap-3">
                                <span>{label.title}{label.artwork && ` (${[label.artwork.title !== label.title && label.artwork.title, label.artwork.artist.name].filter(Boolean).join(', ')})`}{!label.is_active && ', switched off'}</span>
                                {(!label.artwork || ['draft', 'archived'].includes(label.artwork.status)) && <span className="text-amber-800">The code opens nothing, because visitors cannot see the work.</span>}
                                <Action label="Save the QR code" about={label.title} run={() => download(label)} />
                                {label.is_active
                                    ? <Action label="Switch off" about={label.title} question="The printed code leads to nothing until you switch it on again." run={() => api.patch(`/admin/labels/${label.id}`, { is_active: false })} />
                                    : <Action label="Switch on" about={label.title} run={() => api.patch(`/admin/labels/${label.id}`, { is_active: true })} />}
                                <Action label="Remove" about={label.title} question="A printed code stops working for good. A new label gets another code." run={() => api.delete(`/admin/labels/${label.id}`)} />
                            </li>
                        ))}
                    </ul>
                    <SmallForm name="Add a label" button="Add" fields={[{ name: 'title', label: 'Text, when it is not the title of the work', maxLength: 255 }]}
                        run={({ artwork_id, title }) => api.post(`/admin/exhibitions/${show.id}/labels`, { artwork_id: Number(artwork_id), title: title || null })}>
                        <Pick name="artwork_id" label="Artwork" from="/admin/artworks" required />
                    </SmallForm>
                </Section>
            )}
        </Frame>
    );
}

type RouteRow = Values & { id: number; title: string; difficulty: string; walking_distance_km: number | null; is_published: boolean; stops: { id: number; sort_order: number; notes: string | null; venue: Named }[] };
export function RoutesPage() {
    return (
        <AdminList<RouteRow> title="City routes" url="/admin/artmetro/routes" search="Title" beside={add('/admin/routes/new', 'New route')}
            columns={[
                { head: 'Title', cell: (row) => <Link to={`/admin/routes/${row.id}`} className={LINK}>{row.title}</Link> }, { head: 'How hard', cell: (row) => words(row.difficulty) },
                { head: 'Distance', cell: (row) => (row.walking_distance_km === null ? null : `${row.walking_distance_km} km`) }, { head: 'Stops', cell: (row) => row.stops.length }, { head: 'Published', cell: (row) => (row.is_published ? 'Yes' : 'No') },
            ]} />
    );
}
export function RoutePage() {
    const { data: route, error } = useRecord<RouteRow>('/admin/artmetro/routes');
    const url = `/admin/artmetro/routes/${route?.id}`;
    return (
        <Frame title={route?.title} list="/admin/routes" error={error} status={route && (route.is_published ? 'published' : 'draft')} facts={route && `${words(route.difficulty)}${route.walking_distance_km === null ? '' : `, ${route.walking_distance_km} km`}.`}
            actions={route && <Action label={route.is_published ? 'Withdraw' : 'Publish'} about={route.title} question={route.is_published ? 'Visitors do not see the route any more.' : 'Everybody will see the route.'} run={() => api.patch(`${url}/publish`, { is_published: !route.is_published })} />}
            form={(done) => route && <RecordForm name="Change the route" fields={ROUTE_FIELDS} before={route} send={(values) => api.patch(url, values)} onSaved={done} />}>
            {route && (
                <Section title="Stops">
                    <ul className="mb-6 space-y-2 text-sm">
                        {route.stops.map((stop) => (
                            <li key={stop.id} className="flex flex-wrap items-center gap-3">
                                <span>{stop.sort_order}. {venueLink(stop.venue)}{stop.notes && `, ${stop.notes}`}</span>
                                <Action label="Remove" about={stop.venue.name} run={() => api.delete(`${url}/stops/${stop.id}`)} />
                            </li>
                        ))}
                    </ul>
                    <SmallForm name="Add a stop" button="Add" fields={[{ name: 'sort_order', label: 'Place in the order', type: 'number', min: 1, max: 65_535, required: true, defaultValue: Math.max(0, ...route.stops.map(({ sort_order }) => sort_order)) + 1 }, { name: 'notes', label: 'Note for the visitor', maxLength: 500 }]}
                        run={({ venue_id, sort_order, notes }) => {
                            if (!venue_id) throw new Refusal('Please choose a venue.');
                            return api.post(`${url}/stops`, { venue_id: Number(venue_id), sort_order: Number(sort_order), notes: notes || null });
                        }}>
                        <Pick name="venue_id" label="Venue" from="/admin/venues" required />
                    </SmallForm>
                </Section>
            )}
        </Frame>
    );
}
