/**
 * Phase 0.3U — OpsController stub tests
 *
 * OP1  GET  /ops/summary                  — 200
 * OP2  GET  /ops/pending-events           — 200
 * OP3  GET  /ops/failed-outbox            — 200
 * OP4  GET  /ops/consumer-lag             — 200
 * OP5  GET  /ops/fiscal-year/2026         — 200
 * OP6  POST /ops/transfer-outbox/1/retry  — 200
 * OP7  GET  /ops/open-reserves            — 200
 * OP8  GET  /ops/active-consignments      — 200
 * OP9  GET  /ops/zkpo-report/2026         — 200
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';
import { INestApplication } from '@nestjs/common';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

let role = 'admin';
const mockJwtGuard = { canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { id: 1, role }; return true; } };

const mockOpsService = {
  summary: async () => ({ data: { pending_domain_events: 0, failed_outbox: 0, open_reserves: 0 } }),
  pendingDomainEvents: async () => ({ data: [], meta: { count: 0 } }),
  failedOutbox: async () => ({ data: [], meta: { count: 0 } }),
  openReserves: async () => ({ data: [], meta: { count: 0 } }),
  activeConsignments: async () => ({ data: [] }), fiscalYear: async () => ({ data: [] }),
  zkpoReport: async () => ({ data: [] }), consumerLag: async () => ({ data: [] }),
  retryTransfer: async () => ({ message: 'Row #1 reset to pending for retry.' }),
  retryReversal: async (id: number) => ({ message: `Reversal #${id} will be tried again.` }),
  failedReversals: async () => ({ data: [], meta: { count: 0 } }),
  retryDomainEvent: async (id: number) => ({ message: `Event #${id} will be tried again.` }),
};

describe('Phase 0.3U — OpsController', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [OpsController],
      providers: [{ provide: OpsService, useValue: mockOpsService }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(mockJwtGuard)
      .compile();

    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api/v1');
    await app.init();
    await (app as NestFastifyApplication).getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => { await app.close(); });

  it.each(['buyer', 'artist', 'curator', 'operator'])('OP0: %s gets 403', async (r) => {
    role = r;
    try {
      for (const [method, url] of [['GET', 'summary'], ['POST', 'transfer-outbox/1/retry'], ['GET', 'failed-reversals'], ['POST', 'transfer-reversals/1/retry'], ['POST', 'domain-events/1/retry']] as const)
        expect((await (app as NestFastifyApplication).inject({ method, url: `/api/v1/ops/${url}` })).statusCode).toBe(403);
    } finally { role = 'admin'; }
  });

  it('OP1: GET /ops/summary returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/summary' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toHaveProperty('data');
  });

  it('OP2: GET /ops/pending-events returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/pending-events' });
    expect(res.statusCode).toBe(200);
  });

  it('OP3: GET /ops/failed-outbox returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/failed-outbox' });
    expect(res.statusCode).toBe(200);
  });

  it('OP4: GET /ops/consumer-lag returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/consumer-lag' });
    expect(res.statusCode).toBe(200);
  });

  it('OP5: GET /ops/fiscal-year/2026 returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/fiscal-year/2026' });
    expect(res.statusCode).toBe(200);
  });

  it('OP6: POST /ops/transfer-outbox/1/retry returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'POST', url: '/api/v1/ops/transfer-outbox/1/retry', payload: {} });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.message).toContain('reset to pending');
  });

  it('OP6b: POST /ops/domain-events/7/retry returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'POST', url: '/api/v1/ops/domain-events/7/retry', payload: {} });
    expect([res.statusCode, res.json().message]).toEqual([200, 'Event #7 will be tried again.']);
  });

  it('OP7: GET /ops/open-reserves returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/open-reserves' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toHaveProperty('data');
  });

  it('OP8: GET /ops/active-consignments returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/active-consignments' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toHaveProperty('data');
  });

  it('OP9: GET /ops/zkpo-report/2026 returns 200', async () => {
    const res = await (app as NestFastifyApplication).inject({ method: 'GET', url: '/api/v1/ops/zkpo-report/2026' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toHaveProperty('data');
  });
});
