import { cdnUrl, pageUrl, qrSvg } from '../common/public-urls';
import { provenanceGraph } from '../art-lot/provenance-graph';
import { PublicArtwork, europeanaEdm, iiifManifest, linkedArt } from './museum-formats';

const work = (extra: Partial<PublicArtwork> = {}): PublicArtwork => ({
  id: 5n, slug: 'sea', title: 'Sea', medium: 'painting', description: 'Waves', year_created: 1999, license_spdx: null, rights_statement: null,
  primary_image_status: 'confirmed', image_derivatives: '{"thumb":"artworks/5/thumb.webp","large":"artworks/5/large.webp"}',
  users: { name: 'Ana' }, ...extra,
});

describe('Museum formats', () => {
  const before = { ...process.env };
  beforeAll(() => { process.env.APP_URL = 'https://art.test/'; process.env.AWS_URL = 'https://cdn.test/'; });
  afterAll(() => { process.env.APP_URL = before.APP_URL; process.env.AWS_URL = before.AWS_URL; if (!before.APP_URL) delete process.env.APP_URL; if (!before.AWS_URL) delete process.env.AWS_URL; });

  it('describe the artwork with its public image', () => {
    const image = 'https://cdn.test/artworks/5/large.webp';
    expect(linkedArt(work())).toMatchObject({
      id: 'https://art.test/api/v1/artworks/sea/linked-art', _label: 'Sea',
      produced_by: { carried_out_by: [{ _label: 'Ana' }], timespan: { begin_of_the_begin: '1999-01-01T00:00:00Z' } },
      representation: [{ digitally_shown_by: [{ access_point: [{ id: image }] }] }],
    });
    expect(europeanaEdm(work())['@graph'].map((n: any) => n['@type'])).toEqual(['edm:ProvidedCHO', 'ore:Aggregation', 'edm:WebResource']);
    expect(europeanaEdm(work())['@graph'][0]).toMatchObject({ 'edm:type': 'IMAGE' }); // Europeana requires it
    expect(iiifManifest(work())).toMatchObject({ items: [{ items: [{ items: [{ body: { id: image, format: 'image/webp' } }] }] }] });
  });

  it.each([{ primary_image_status: 'processing' }, { primary_image_status: 'pending' }, { image_derivatives: null }, { image_derivatives: 'broken' }, { image_derivatives: '{"large":{}}' }])('show no image without a confirmed public copy: %j', (state) => {
    const hidden = work(state);
    expect(iiifManifest(hidden).items).toEqual([]);
    expect(JSON.stringify([linkedArt(hidden), europeanaEdm(hidden), iiifManifest(hidden)])).not.toContain('cdn.test');
  });

  it.each([
    [{}, undefined, 'http://rightsstatements.org/vocab/CNE/1.0/'],
    [{ license_spdx: 'CC-BY-NC-4.0' }, 'http://creativecommons.org/licenses/by-nc/4.0/'],
    [{ license_spdx: 'CC0-1.0' }, 'http://creativecommons.org/publicdomain/zero/1.0/'],
    [{ license_spdx: 'CC-BY-4.0', rights_statement: 'http://rightsstatements.org/vocab/InC/1.0/' }, 'http://rightsstatements.org/vocab/InC/1.0/'],
    [{ rights_statement: 'All rights reserved' }, undefined, 'http://rightsstatements.org/vocab/CNE/1.0/'],
    [{ rights_statement: 'https://shop.test/terms' }, undefined, 'http://rightsstatements.org/vocab/CNE/1.0/'],
    [{ rights_statement: 'https://creativecommons.org/licenses/by/4.0' }, 'http://creativecommons.org/licenses/by/4.0/'],
  ])('claim only the licence that the artist declared: %j', (declared, iiif, edm = iiif) => {
    expect(iiifManifest(work(declared)).rights).toBe(iiif);
    expect(europeanaEdm(work(declared))['@graph'].slice(1).map((n: any) => n['edm:rights']['@id'])).toEqual([edm, edm]);
  });

  it('survive missing data', () => {
    const bare = work({ medium: null, description: null, year_created: null, users: null, image_derivatives: null });
    expect(linkedArt(bare)).not.toHaveProperty('produced_by');
    expect(iiifManifest(bare)).toMatchObject({ metadata: [], items: [] });
    expect(europeanaEdm(bare)['@graph']).toHaveLength(2);
  });

  it('have no image address without a CDN, and draw a QR code', () => {
    expect(qrSvg('/artworks/sea')).toMatch(/^<svg[^]+<\/svg>$/);
    expect(pageUrl('/artworks/море')).toBe('https://art.test/artworks/%D0%BC%D0%BE%D1%80%D0%B5'); // a QR code holds ASCII only
    expect(linkedArt(work({ slug: 'море' })).id).toBe('https://art.test/api/v1/artworks/%D0%BC%D0%BE%D1%80%D0%B5/linked-art');
    delete process.env.AWS_URL;
    expect(cdnUrl('a')).toBeNull();
    process.env.AWS_URL = 'https://cdn.test/';
  });
});

it('provenance lists the events and galleries, and never a person', () => {
  const at = new Date('2026-01-01T00:00:00Z');
  const lot = { id: 3n, status: 'sold', created_at: at, artworks: { id: 5n, user_id: 9n, title: 'Sea', created_at: at } };
  const { '@graph': graph } = provenanceGraph(lot, [
    { id: 1n, event_type: 'art_lot.sold', payload: '{"buyer_id":77,"seller_id":78,"user_id":79,"email":"x@y.z"}', created_at: at },
    { id: 2n, event_type: 'offer.accepted', payload: '{"buyer_id":77,"gallery_id":4}', created_at: at },
    { id: 3n, event_type: 'offer.countered', payload: '{"gallery_id":4}', created_at: at },
    { id: 4n, event_type: 'odd', payload: 'broken', created_at: at },
  ]);
  expect(graph.map((n) => n['@id'])).toEqual([
    'arto:artwork/5', 'arto:art-lot/3', 'arto:activity/domain-event/1', 'arto:activity/domain-event/2', 'arto:gallery/4', 'arto:activity/domain-event/3', 'arto:activity/domain-event/4',
  ]);
  expect(graph[2]).toMatchObject({ '@type': ['prov:Activity', 'arto:ArtLotSold'] });
  expect(graph[3]).toMatchObject({ 'prov:wasAssociatedWith': [{ '@id': 'arto:gallery/4' }] });
  expect(JSON.stringify(graph)).not.toMatch(/x@y\.z|7[789]/);
});
