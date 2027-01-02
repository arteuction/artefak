/** An artwork in the formats of museums and libraries: Linked Art, Europeana EDM and IIIF. */
import { cdnUrl, pageUrl } from '../common/public-urls';

export const LD_JSON = 'application/ld+json';
export const IIIF_PRESENTATION = `${LD_JSON};profile="http://iiif.io/api/presentation/3/context.json"`;

export interface PublicArtwork {
  id: bigint; slug: string; title: string; medium: string | null; description: string | null; year_created: number | null;
  license_spdx: string | null; rights_statement: string | null;
  primary_image_status: string | null; image_derivatives: string | null;
  users: { name: string } | null;
}

const url = (artwork: Pick<PublicArtwork, 'slug'>, path: string) => pageUrl(`/api/v1/artworks/${artwork.slug}/${path}`);
const en = (value: string) => ({ en: [value] });
const without = <T extends object>(document: T) => Object.fromEntries(Object.entries(document).filter(([, v]) => v !== null && v !== undefined));

/** The public WebP copy of a confirmed image. The uploaded original is private and is never linked. */
function image(artwork: Pick<PublicArtwork, 'primary_image_status' | 'image_derivatives'>): string | null {
  if (artwork.primary_image_status !== 'confirmed') return null;
  let copies: { large?: unknown; medium?: unknown } | null = null;
  try { copies = JSON.parse(artwork.image_derivatives ?? 'null'); } catch { /* no copies known */ }
  const key = copies?.large ?? copies?.medium;
  return typeof key === 'string' ? cdnUrl(key) : null;
}

/** What the artist declared, as a URI that Europeana and IIIF know. Laravel publishes every image under a Creative Commons licence. */
function rights(artwork: PublicArtwork): string | null {
  const known = /^https?:\/\/(creativecommons\.org\/(?:licenses|publicdomain)\/[a-z0-9./-]+|rightsstatements\.org\/vocab\/[A-Za-z0-9./-]+)$/.exec(artwork.rights_statement ?? '');
  if (known) return `http://${known[1].replace(/\/*$/, '/')}`;
  const cc = /^CC-(BY(?:-NC)?(?:-ND|-SA)?)-(\d\.\d)$/.exec(artwork.license_spdx ?? '');
  if (cc) return `http://creativecommons.org/licenses/${cc[1].toLowerCase()}/${cc[2]}/`;
  return artwork.license_spdx === 'CC0-1.0' ? 'http://creativecommons.org/publicdomain/zero/1.0/' : null;
}
const NOT_EVALUATED = 'http://rightsstatements.org/vocab/CNE/1.0/';

export function linkedArt(artwork: PublicArtwork) {
  const { title, year_created: year } = artwork;
  const shown = image(artwork);
  const kind = (id: number, label: string) => [{ id: `http://vocab.getty.edu/aat/${id}`, type: 'Type', _label: label }];
  return without({
    '@context': 'https://linked.art/ns/v1/linked-art.json',
    id: url(artwork, 'linked-art'),
    type: 'HumanMadeObject',
    _label: title,
    identified_by: [{ type: 'Name', content: title, classified_as: kind(300404670, 'Primary Name') }],
    // The date belongs to the production. Laravel puts it on the object, where Linked Art has no such field.
    produced_by: artwork.users || year ? without({
      type: 'Production',
      carried_out_by: artwork.users ? [{ type: 'Person', _label: artwork.users.name }] : null,
      timespan: year ? { type: 'TimeSpan', begin_of_the_begin: `${year}-01-01T00:00:00Z`, end_of_the_end: `${year}-12-31T23:59:59Z`, _label: String(year) } : null,
    }) : null,
    made_of: artwork.medium ? [{ type: 'Material', _label: artwork.medium }] : [],
    referred_to_by: artwork.description ? [{ type: 'LinguisticObject', content: artwork.description, classified_as: kind(300080091, 'Description') }] : [],
    representation: shown ? [{ type: 'VisualItem', digitally_shown_by: [{ type: 'DigitalObject', format: 'image/webp', access_point: [{ id: shown, type: 'DigitalObject' }] }] }] : [],
  });
}

export function europeanaEdm(artwork: PublicArtwork) {
  const [cho, aggregation] = ['cho', 'agg'].map((part) => url(artwork, `edm#${part}`));
  const shown = image(artwork);
  const declared = { '@id': rights(artwork) ?? NOT_EVALUATED };
  return {
    '@context': {
      edm: 'http://www.europeana.eu/schemas/edm/', ore: 'http://www.openarchives.org/ore/terms/', dc: 'http://purl.org/dc/elements/1.1/',
      dcterms: 'http://purl.org/dc/terms/', skos: 'http://www.w3.org/2004/02/skos/core#', rdaGr2: 'http://rdvocab.info/ElementsGr2/',
    },
    '@graph': [
      without({
        '@id': cho, '@type': 'edm:ProvidedCHO', 'edm:type': 'IMAGE', 'dc:title': artwork.title, 'dc:type': 'PhysicalObject',
        'dc:description': artwork.description, 'dcterms:medium': artwork.medium,
        'dcterms:created': artwork.year_created ? String(artwork.year_created) : null,
        'dc:creator': artwork.users?.name, 'dc:rights': artwork.license_spdx,
      }),
      without({
        '@id': aggregation, '@type': 'ore:Aggregation', 'edm:aggregatedCHO': { '@id': cho },
        'edm:dataProvider': 'ARTeuCtion', 'edm:provider': 'ARTeuCtion', 'edm:rights': declared,
        'edm:isShownAt': { '@id': pageUrl(`/artworks/${artwork.slug}`) }, 'edm:isShownBy': shown ? { '@id': shown } : null,
      }),
      ...(shown ? [{ '@id': shown, '@type': 'edm:WebResource', 'dc:format': 'image/webp', 'edm:rights': declared }] : []),
    ],
  };
}

export function iiifManifest(artwork: PublicArtwork) {
  const id = url(artwork, 'iiif/manifest');
  const shown = image(artwork);
  const row = (label: string, value: string | number | null | undefined) => (value ? [{ label: en(label), value: en(String(value)) }] : []);
  return without({
    '@context': 'http://iiif.io/api/presentation/3/context.json',
    id, type: 'Manifest', label: en(artwork.title),
    summary: artwork.description ? en(artwork.description) : null,
    metadata: [...row('Creator', artwork.users?.name), ...row('Medium', artwork.medium), ...row('Date', artwork.year_created)],
    requiredStatement: artwork.users ? { label: en('Attribution'), value: en(artwork.users.name) } : null,
    rights: rights(artwork),
    items: shown ? [{
      id: `${id}/canvas/1`, type: 'Canvas', label: en(artwork.title), width: 1000, height: 1000, // required, but the real size is not stored
      items: [{
        id: `${id}/page/1`, type: 'AnnotationPage',
        items: [{ id: `${id}/annotation/1`, type: 'Annotation', motivation: 'painting', target: `${id}/canvas/1`, body: { id: shown, type: 'Image', format: 'image/webp' } }],
      }],
    }] : [],
  });
}

/** For search engines: https://schema.org/VisualArtwork */
export function schemaOrg(
  artwork: Omit<PublicArtwork, 'license_spdx' | 'rights_statement'> & { is_original: boolean; edition_total: number | null },
  sdgs: number[],
) {
  return without({
    '@context': 'https://schema.org',
    '@type': 'VisualArtwork',
    name: artwork.title,
    url: pageUrl(`/artworks/${artwork.slug}`),
    description: artwork.description || null,
    artMedium: artwork.medium,
    dateCreated: artwork.year_created ? String(artwork.year_created) : null,
    creator: artwork.users ? { '@type': 'Person', name: artwork.users.name } : null,
    image: image(artwork),
    sameAs: [url(artwork, 'linked-art')],
    additionalProperty: [{ '@type': 'PropertyValue', name: 'iiifManifest', value: url(artwork, 'iiif/manifest') }],
    keywords: sdgs.length ? sdgs.map((sdg) => `UN SDG ${sdg}`).join(', ') : null,
    artEdition: artwork.is_original ? 'original' : artwork.edition_total ? `edition of ${artwork.edition_total}` : null,
  });
}
