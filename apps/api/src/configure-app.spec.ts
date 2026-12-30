import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { configureApp, laravelUrl } from './configure-app';

it.each([
  ['/api/artifacts/T0ken', '/api/v1/artmetro/artifacts/T0ken'],
  ['/api/artifacts/T0ken/scans?x=1', '/api/v1/artmetro/artifacts/T0ken/scans?x=1'],
  ['/api/routes', '/api/v1/artmetro/routes'],
  ['/api/routes?page=2', '/api/v1/artmetro/routes?page=2'],
  ['/api/routesomething', '/api/routesomething'],
  ['/api/v1/artworks', '/api/v1/artworks'],
  ['/x/api/routes', '/x/api/routes'],
])('ArtMetro answers at its Laravel address: %s', (from, to) => expect(laravelUrl(from)).toBe(to));

it('a request without a body, and a number that is too long for any row, do not break a route', async () => {
  @Controller('things')
  class Things {
    @Post() add(@Body() dto: Record<string, unknown>) { return { name: dto.name ?? 'none' }; }
    @Get(':thing') show(@Param('thing') thing: string) { return { thing }; }
  }
  const module = await Test.createTestingModule({ controllers: [Things] }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const ask = async (method: 'GET' | 'POST', url: string, payload?: object) => { const { statusCode, payload: body } = await app.inject({ method, url: `/api/v1/things${url}`, payload }); return [statusCode, JSON.parse(body)]; };
  try {
    expect(await ask('POST', '')).toEqual([201, { name: 'none' }]);
    expect(await ask('POST', '', { name: 'x' })).toEqual([201, { name: 'x' }]);
    expect(await ask('GET', '/999999999999999999')).toEqual([200, { thing: '999999999999999999' }]);
    expect(await ask('GET', '/99999999999999999999')).toEqual([404, expect.objectContaining({ statusCode: 404 })]);
  } finally { await app.close(); }
});
