import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { imageCopies } from '../artwork/artwork-view';
import { byIdOrSlug } from '../common/slug';
import { appUrl, cdnUrl, pageUrl } from '../common/public-urls';
import { PrismaService } from '../prisma.service';

/** What the public can open. These are the same conditions as in the routes that show the page. */
const ARTWORKS = { status: { in: ['listed', 'in_auction', 'sold'] }, deleted_at: null } satisfies Prisma.artworksWhereInput;
const ARTISTS = { status: 'approved', deleted_at: null } satisfies Prisma.artist_profilesWhereInput;
const BOOKS = { status: 'published', deleted_at: null } satisfies Prisma.BookWhereInput;
const AUCTIONS = { status: { in: ['published', 'live', 'closed'] } } satisfies Prisma.AuctionWhereInput;

/** One file covers this many numbers of rows. A search engine reads at most 50,000 addresses from one file. */
const PER_FILE = 10_000;
const KINDS = ['artworks', 'artists', 'books', 'venues', 'galleries', 'routes', 'auctions'] as const;
type Kind = typeof KINDS[number];
type Row = { id: bigint; slug: string; updated_at: Date | null };
/** What a link shows in a message or a post. */
type Preview = { title: string; text: string | null; path: string; image: string | null; type: 'website' | 'article' | 'profile' | 'book' };

export const escape = (text: string) => text
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '') // XML has no place for these, not even escaped
  .replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);
const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const SCHEMA = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';

@Injectable()
export class SiteService {
  constructor(private readonly prisma: PrismaService) {}

  /** SEARCH_INDEXING=false keeps an installation for trying out away from the results of search engines. */
  robots(env: NodeJS.ProcessEnv = process.env): string {
    if (env.SEARCH_INDEXING === 'false') return 'User-agent: *\nDisallow: /\n';
    const closed = ['/admin', '/dashboard', '/account', '/gallery/', '/offers', '/bids', '/watchlist', '/wins', '/library/mine$', '/reset-password', '/confirm-email', '/verify-email'];
    return `User-agent: *\n${closed.map((path) => `Disallow: ${path}\n`).join('')}\nSitemap: ${appUrl()}/sitemap.xml\n`;
  }

  /** The list of files. A file for every 10,000 numbers, so a new work changes only the last one. */
  async index(): Promise<string> {
    const files = (await Promise.all(KINDS.map(async (kind) => {
      const last = await this.rows(kind, {}, { orderBy: { id: 'desc' }, take: 1 });
      return Array.from({ length: last[0] ? Number((last[0].id - 1n) / BigInt(PER_FILE)) + 1 : 0 }, (_, i) => `${kind}-${i + 1}`);
    }))).flat();
    return `${XML}<sitemapindex ${SCHEMA}>\n${['pages', ...files].map((name) => `<sitemap><loc>${escape(pageUrl(`/sitemaps/${name}.xml`))}</loc></sitemap>`).join('\n')}\n</sitemapindex>\n`;
  }

  async file(name: string): Promise<string> {
    if (name === 'pages.xml') return this.addresses(['/', '/artworks', '/artists', '/auctions', '/library', '/library/books', '/metro', '/galleries'].map((path) => ({ path, at: null })));
    const [, kind, part] = /^([a-z]+)-([1-9]\d{0,8})\.xml$/.exec(name) ?? [];
    if (!KINDS.includes(kind as Kind)) throw new NotFoundException();
    const from = (BigInt(part!) - 1n) * BigInt(PER_FILE);
    const rows = await this.rows(kind as Kind, { id: { gt: from, lte: from + BigInt(PER_FILE) } }, { orderBy: { id: 'asc' } });
    return this.addresses(rows.map((row) => ({ path: this.path(kind as Kind, row), at: row.updated_at })));
  }

  private path(kind: Kind, { id, slug }: Pick<Row, 'id' | 'slug'>): string {
    return { artworks: `/artworks/${slug}`, artists: `/artists/${slug}`, books: `/library/${slug}`, venues: `/metro/${slug}`, galleries: `/galleries/${slug}`, routes: `/metro/routes/${id}`, auctions: `/auctions/${id}` }[kind];
  }

  private rows(kind: Kind, id: object, rest: { orderBy: { id: 'asc' | 'desc' }; take?: number }): Promise<Row[]> {
    const select = { id: true, slug: true, updated_at: true } as const;
    switch (kind) {
      case 'artworks': return this.prisma.artworks.findMany({ where: { ...ARTWORKS, ...id }, select, ...rest });
      case 'artists':  return this.prisma.artist_profiles.findMany({ where: { ...ARTISTS, ...id }, select, ...rest });
      case 'books':    return this.prisma.book.findMany({ where: { ...BOOKS, ...id }, select, ...rest });
      case 'venues':   return this.prisma.venues.findMany({ where: { is_active: true, ...id }, select, ...rest });
      case 'galleries': return this.prisma.galleries.findMany({ where: { status: 'active', ...id }, select, ...rest });
      case 'routes':   return this.prisma.artmetro_routes.findMany({ where: { is_published: true, ...id }, select, ...rest });
      case 'auctions': return this.prisma.auction.findMany({ where: { ...AUCTIONS, ...id }, select, ...rest });
    }
  }

  private addresses(pages: { path: string; at: Date | null }[]): string {
    return `${XML}<urlset ${SCHEMA}>\n${pages.map(({ path, at }) =>
      `<url><loc>${escape(pageUrl(path))}</loc>${at ? `<lastmod>${at.toISOString()}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>\n`;
  }

  /**
   * A small page for programs that show a link in a message or a post. They run no JavaScript, so the website is empty
   * for them. The web server sends only them here (resources/frontend/Caddyfile).
   */
  async preview(section: string, key: string): Promise<string> {
    const { title, text, path, image, type } = await this.find(section, key);
    const short = text?.replace(/\s+/g, ' ').trim() ?? '';
    const description = escape([...short].length > 200 ? `${[...short].slice(0, 199).join('')}…` : short || 'Art, auctions and books on ARTeuCtion.');
    const [name, url] = [escape(title), escape(pageUrl(path))];
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${name} — ARTeuCtion</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${url}">
<meta property="og:site_name" content="ARTeuCtion">
<meta property="og:type" content="${type}">
<meta property="og:title" content="${name}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${url}">${image ? `
<meta property="og:image" content="${escape(encodeURI(image))}">
<meta property="og:image:alt" content="${name}">` : ''}
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
</head>
<body><h1>${name}</h1><p>${description}</p><p><a href="${url}">${url}</a></p></body>
</html>
`;
  }

  private async find(section: string, key: string): Promise<Preview> {
    const where = byIdOrSlug(key);
    switch (section) {
      case 'artworks': {
        const row = await this.prisma.artworks.findFirst({
          where: { ...where, ...ARTWORKS }, select: { id: true, slug: true, title: true, description: true, image_derivatives: true, users: { select: { name: true } } },
        });
        if (!row) break;
        const copies = imageCopies(row.image_derivatives);
        return { title: `${row.title}, ${row.users.name}`, text: row.description, path: this.path('artworks', row), image: cdnUrl(copies?.large ?? copies?.medium), type: 'article' };
      }
      case 'artists': {
        const row = await this.prisma.artist_profiles.findFirst({ where: { ...where, ...ARTISTS }, select: { id: true, slug: true, display_name: true, bio: true } });
        if (!row) break;
        return { title: row.display_name, text: row.bio, path: this.path('artists', row), image: null, type: 'profile' };
      }
      case 'library': {
        const row = await this.prisma.book.findFirst({ where: { ...where, ...BOOKS }, select: { id: true, slug: true, title: true, short_description: true, description: true } });
        if (!row) break;
        return { title: row.title, text: row.short_description ?? row.description, path: this.path('books', row), image: null, type: 'book' };
      }
      case 'metro': {
        const row = await this.prisma.venues.findFirst({ where, select: { id: true, slug: true, name: true, description: true } });
        if (!row) break;
        return { title: row.name, text: row.description, path: this.path('venues', row), image: null, type: 'website' };
      }
      case 'auctions': {
        const row = await this.prisma.auction.findFirst({ where: { ...where, ...AUCTIONS }, select: { id: true, slug: true, title: true, description: true } });
        if (!row) break;
        return { title: row.title, text: row.description, path: this.path('auctions', row), image: null, type: 'website' };
      }
    }
    throw new NotFoundException();
  }
}
