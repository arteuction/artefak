import axios from 'axios';
import { API_BASE, attachSession } from './session';

export const api = axios.create({
    baseURL: API_BASE,
    headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
    },
});

attachSession(api);

export type PaginatedResponse<T> = {
    data: T[];
    meta: {
        current_page: number;
        last_page: number;
        per_page: number;
        total: number;
    };
    links: {
        next: string | null;
        prev: string | null;
    };
};

export type ArtworkImageDerivatives = {
    thumb?: string;   /* 400×400 square crop, WebP */
    medium?: string;  /* 800px wide, proportional, WebP */
    large?: string;   /* 1600px wide, proportional, WebP */
};

export type Artwork = {
    id: number;
    title: string;
    slug: string;
    status: string;
    medium: string | null;
    dimensions: string | null;
    year_created: number | null;
    description: string | null;
    is_original: boolean;
    edition_number: number | null;
    edition_total: number | null;
    created_at: string;
    updated_at: string;
    artist: { id: number; name: string; profile_slug: string | null };
    image_derivatives: ArtworkImageDerivatives | null;
    primary_image_status: 'pending' | 'confirmed' | 'processing' | null;
};

/** Converts a backend storage key to a public URL. Returns null if key is falsy or base URL not configured. */
export function imageUrl(key: string | null | undefined): string | null {
    const base = (import.meta.env.VITE_STORAGE_URL as string | undefined) ?? '';
    if (!key || !base) return null;
    return `${base}/${key}`;
}

export type ArtistProfile = {
    id: number;
    display_name: string;
    slug: string;
    bio: string | null;
    website: string | null;
    instagram_handle: string | null;
};

export type ArtistPortfolio = {
    profile: ArtistProfile;
    artworks: {
        data: Artwork[];
        meta: { total: number; current_page: number; last_page: number };
    };
    recent_sales: Array<{
        id: number; title: string; slug: string;
        auction_item_id: number; auction_item_status: string;
    }>;
};

export type Auction = {
    id: number;
    title: string;
    slug: string;
    status: string;
    starts_at: string | null;
    ends_at: string | null;
    created_at: string;
    /** Where it takes place. Not every auction has a place. */
    venue?: { id: number; name: string; slug: string; address: string | null; city: string } | null;
};

/** "Hall, 1 Main Street, Vidin" */
export const placeText = ({ name, address, city }: NonNullable<Auction['venue']>): string => [name, address, city].filter(Boolean).join(', ');

export type GalleryConsignment = {
    id: number;
    artwork_id: number;
    gallery_id: number | null;
    status: 'draft' | 'active' | 'completed' | 'expired' | 'terminated';
    commission_bps: number;
    notes: string | null;
    starts_at: string | null;
    ends_at: string | null;
    created_at: string;
    artwork?: { id: number; title: string; slug: string; status: string; medium: string | null };
    gallery: { id: number; name: string; slug: string } | null;
    owner: { id: number; name: string };
    /** Of its sale that is not finished. */
    lot_status: string | null;
    /** The signed-in user is the owner or sells it for the owner. */
    own: boolean;
    /** They decide for the gallery. The other three are steps that they can take now. */
    can_review: boolean;
    can_start: boolean;
    can_sell: boolean;
    can_end: boolean;
};

export type SellNowOffer = {
    id: number;
    art_lot_id: number;
    offered_price_cents: number;
    counter_price_cents: number | null;
    agreed_price_cents: number | null;
    currency: string;
    status: 'submitted' | 'countered' | 'accepted' | 'rejected' | 'expired' | 'paid' | 'delivered' | 'closed';
    notes: string | null;
    expires_at: string | null;
    created_at: string;
    updated_at: string;
    artwork?: { id: number; title: string; slug: string };
    /** Only in the list of the buyer. */
    delivery?: Delivery | null;
    /** The whole payment was given back. */
    refunded?: boolean;
};

export type Venue = {
    id: number;
    name: string;
    slug: string;
    address: string | null;
    city: string | null;
    description: string | null;
    lat: number | null;
    lng: number | null;
    website_url: string | null;
    status: 'active' | 'inactive';
    /** For each day, such as { Mon: '10:00-18:00' }. Only the page of one venue has them. */
    opening_hours?: Record<string, unknown> | null;
};

export type VenueArtwork = {
    id: number;
    artwork: {
        id: number;
        title: string;
        slug: string;
        medium: string | null;
        artist: { id: number; name: string };
    };
    location_label: string | null;
    iiif_manifest_url: string | null;
    qr_token: string | null;
};

export type BookAuthor = {
    id: number;
    name: string;
    role: string | null;
    royalty_bps: number | null;
};

export type Publication = {
    id: number;
    title: string;
    slug: string;
    description: string | null;
    short_description: string | null;
    isbn: string | null;
    publisher: string | null;
    language: string | null;
    page_count: number | null;
    publication_year: number | null;
    price_cents: number;
    currency: string;
    is_free: boolean;
    status: 'draft' | 'pending_review' | 'published' | 'rejected' | 'unpublished';
    is_featured: boolean;
    created_at: string;
    book_authors?: Array<{ author: BookAuthor; role: string | null }>;
    files?: Array<{ id: number; type: string; size_bytes: number | null; version: string | null }>;
    // entitlement computed by backend when authenticated
    access?: 'none' | 'purchased' | 'free';
    /** Of the approved reviews, such as "4.50". */
    avg_rating?: string | null;
    review_count?: number;
};

/** One lot in an auction. `id` is the number that bids and live updates use. */
export type AuctionItem = {
    id: number;
    auction_id: number;
    lot_number: number;
    status: 'pending' | 'open' | 'reserve_not_met' | 'sold' | 'passed' | 'canceled';
    currency: string;
    estimate_low_cents?: number | null;
    estimate_high_cents?: number | null;
    starting_bid_cents: number | null;
    current_bid_cents: number | null;
    bid_count: number;
    /** The lowest bid that the API accepts now. */
    next_bid_cents: number;
    /** `slug` is null when the work was taken off the website. */
    artwork: { id: number; title: string; slug: string | null; medium: string | null; image_derivatives: ArtworkImageDerivatives | null };
};

/** Whether bidders may, or must, give a maximum up to which the API bids for them. */
export type AutomaticBidding = 'disabled' | 'enabled' | 'required';

/** A lot on which the signed-in user has bid. `maximum_cents` is set while we bid for them. */
export type MyLot = { auction_item_id: number; leading: boolean; amount_cents: number; maximum_cents: number | null };

/** One thing that the signed-in user sells. */
export type LotForSale = {
    id: number;
    sale_mode: string;
    status: string;
    currency: string;
    starting_bid_cents: number | null;
    /** Only the seller and the staff may see it. */
    reserve_price_cents: number | null;
    buy_now_price_cents: number | null;
    created_at: string | null;
    artwork: Pick<Artwork, 'id' | 'title' | 'slug' | 'image_derivatives'>;
    open_offers: number;
    auction: { id: number; title: string; status: string; starts_at: string; ends_at: string; item_status: string } | null;
    /** The highest bid stayed below the reserve price, and the seller has not decided yet. After a counter-offer they can only decline. */
    waiting_bid: { reserve_id: number; amount_cents: number; counter_offer_cents: number | null } | null;
    /** Of a sold lot: the whole payment was given back. */
    refunded: boolean;
    /** Of a sold lot: the price, and how far the sale is. */
    sale: { price_cents: number | null; progress: 'unpaid' | 'paid' | 'shipped' | 'delivered' | 'disputed' | null } | null;
    /** After such a refund: the work is still with this person, and has no later lot. */
    can_sell_again: boolean;
};

/** A lot of an auction that the signed-in user has won. */
export type Delivery = {
    shipping_name: string; shipping_line1: string; shipping_line2: string | null; shipping_city: string;
    shipping_postal_code: string; shipping_country: string;
    carrier: string | null; tracking_number: string | null; shipped_at: string | null; delivered_at: string | null;
};

export type WonLot = {
    id: number;
    lot_number: number;
    fulfillment_status: 'none' | 'awaiting_payment' | 'paid' | 'preparing' | 'shipped' | 'delivered' | 'payment_failed' | 'returned';
    payment_status: 'authorized' | 'authorization_expired' | 'captured' | 'canceled' | 'failed' | null;
    payment_deadline: string | null;
    /** The whole payment was given back, so the sale is over. */
    refunded: boolean;
    amount_cents: number | null;
    currency: string;
    auction: { id: number; title: string; slug: string };
    artwork: { id: number; title: string; slug: string; image_derivatives: ArtworkImageDerivatives | null };
    delivery: Delivery | null;
};

/** A lot of an auction on which the signed-in user has bid. */
export type BidLot = {
    id: number;
    lot_number: number;
    auction: { id: number; title: string; slug: string; status: string; ends_at: string };
    artwork: { id: number; title: string; slug: string; image_derivatives: ArtworkImageDerivatives | null };
    currency: string;
    /** Their highest bid. */
    amount_cents: number;
    /** Up to this we bid for them now. */
    maximum_cents: number | null;
    /** `waiting`: the highest bid is below the reserve price, and the seller decides. */
    result: 'leading' | 'outbid' | 'waiting' | 'won' | 'lost' | 'not_sold';
    /** The bank still keeps money for a bid on this lot. */
    reserved: boolean;
};

/** One thing that the user keeps an eye on. `subject` is null when it is gone or not public any more. */
export type WatchedThing = { id: number; subject_type: string; subject_id: number; subject: {
    title?: string; slug?: string; status: string; image_derivatives?: ArtworkImageDerivatives | null;
    /** Of a lot. */
    artwork?: { title: string; slug: string; image_derivatives: ArtworkImageDerivatives | null };
    auction?: { id: number; title: string };
} | null };

/** A lot on the page of its artwork. */
export type LotOfArtwork = ArtLot & {
    buy_now_expires_at: string | null;
    /** The signed-in user sells it. */
    own: boolean;
    /** Announced or running. */
    auction: { id: number; title: string; status: 'published' | 'live'; starts_at: string; ends_at: string; item_status: AuctionItem['status'] } | null;
};

export type ArtLot = {
    id: number;
    sale_mode: string;
    status: string;
    starting_bid_cents: number | null;
    buy_now_price_cents: number | null;
    currency: string;
};
