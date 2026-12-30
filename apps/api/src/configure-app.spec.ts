import { laravelUrl } from './configure-app';

it.each([
  ['/api/artifacts/T0ken', '/api/v1/artmetro/artifacts/T0ken'],
  ['/api/artifacts/T0ken/scans?x=1', '/api/v1/artmetro/artifacts/T0ken/scans?x=1'],
  ['/api/routes', '/api/v1/artmetro/routes'],
  ['/api/routes?page=2', '/api/v1/artmetro/routes?page=2'],
  ['/api/routesomething', '/api/routesomething'],
  ['/api/v1/artworks', '/api/v1/artworks'],
  ['/x/api/routes', '/x/api/routes'],
])('ArtMetro answers at its Laravel address: %s', (from, to) => expect(laravelUrl(from)).toBe(to));
