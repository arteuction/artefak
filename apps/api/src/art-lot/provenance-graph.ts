/** Port of Laravel BuildProvenanceGraph: the history of a lot as W3C PROV-O. */
type Json = Record<string, any>;
interface Lot { id: bigint; status: string; created_at: Date | null; artworks: { id: bigint; user_id: bigint; title?: string; created_at: Date | null } }
interface Event { id: bigint; event_type: string; payload: string; created_at: Date | null }

export function provenanceGraph(lot: Lot, events: Event[]) {
  const { artworks: artwork } = lot;
  const nodes = new Map<string, Json>();
  const add = (id: string, node: Json) => { if (!nodes.has(id)) nodes.set(id, { '@id': id, ...node }); };
  const [artworkId, lotId] = [`arto:artwork/${artwork.id}`, `arto:art-lot/${lot.id}`];

  add(artworkId, {
    '@type': ['prov:Entity', 'arto:Artwork'], 'prov:wasAttributedTo': { '@id': `arto:artist/${artwork.user_id}` },
    'arto:title': artwork.title, 'arto:createdAt': artwork.created_at,
  });
  add(lotId, { '@type': ['prov:Entity', 'arto:ArtLot'], 'arto:status': lot.status, 'arto:createdAt': lot.created_at, 'prov:wasDerivedFrom': { '@id': artworkId } });

  for (const event of events) {
    const payload: Json = parsed(event.payload);
    // Galleries only. The graph is public, so it never names a person, not even by id.
    const gallery = payload.gallery_id ? `arto:gallery/${payload.gallery_id}` : null;
    add(`arto:activity/domain-event/${event.id}`, {
      '@type': ['prov:Activity', `arto:${event.event_type.split(/[.\-_]/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')}`],
      'prov:used': [{ '@id': lotId }],
      'prov:endedAtTime': { '@type': 'xsd:dateTime', '@value': event.created_at },
      ...(gallery ? { 'prov:wasAssociatedWith': [{ '@id': gallery }] } : {}),
    });
    if (gallery) add(gallery, { '@type': ['prov:Agent', 'arto:Gallery'] });
  }
  return {
    '@context': { prov: 'http://www.w3.org/ns/prov#', xsd: 'http://www.w3.org/2001/XMLSchema#', arto: 'https://arteuction.example/vocab#' },
    '@graph': [...nodes.values()],
  };
}

function parsed(payload: string): Json {
  try { return JSON.parse(payload) ?? {}; } catch { return {}; }
}
