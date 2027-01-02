/** Evidence, API clients, partners and domain events: who may call them and what they call. */
import { Test } from '@nestjs/testing';
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ApiClientsService } from './api-clients.service';
import { BackOfficeService } from './back-office.service';
import { EvidenceController, ApiClientController, PartnerController, DomainEventController, SdgClaimImpactController } from './misc.controller';

let role = 'admin';
const guard = { canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { id: 7, role }; return true; } };
const call = (method: string) => (...args: unknown[]) => ({ method, args });
const office = { evidenceList: call('evidenceList'), evidence: call('evidence'), verifyEvidence: call('verifyEvidence'), domainEvents: call('domainEvents') };
const clients = { list: call('list'), create: call('create'), revoke: call('revoke'), onboardPartner: call('onboardPartner') };

describe('Evidence, API clients, partners and domain events', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [EvidenceController, ApiClientController, PartnerController, DomainEventController, SdgClaimImpactController],
      providers: [{ provide: BackOfficeService, useValue: office }, { provide: ApiClientsService, useValue: clients }],
    }).overrideGuard(JwtAuthGuard).useValue(guard).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  beforeEach(() => { role = 'admin'; });
  afterAll(async () => { await app.close(); });

  const inject = (method: any, url: string) => app.inject({ method, url, payload: method === 'POST' ? { a: 1 } : undefined });

  it.each([
    ['GET', '/evidence?type=x', 200, 'evidenceList', [{ type: 'x' }]],
    ['GET', '/evidence/3', 200, 'evidence', [3]],
    ['POST', '/evidence/3/verify', 200, 'verifyEvidence', [7, 3, { a: 1 }]],
    ['GET', '/api-clients', 200, 'list', [{}]],
    ['POST', '/api-clients', 201, 'create', [7, { a: 1 }]],
    ['POST', '/partners/onboard', 201, 'onboardPartner', [7, { a: 1 }]],
    ['GET', '/domain-events', 200, 'domainEvents', [{}]],
  ])('%s %s answers %i through %s', async (method, url, status, name, args) => {
    const res = await inject(method, url);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ method: name, args });
  });

  it('revoking a key answers 204, and recording an impact event 501', async () => {
    expect((await inject('DELETE', '/api-clients/3')).statusCode).toBe(204);
    expect((await inject('POST', '/sdg-claims/1/impact-events')).statusCode).toBe(501);
  });

  it('operators see evidence, but no keys, partners or events', async () => {
    role = 'operator';
    expect((await inject('GET', '/evidence')).statusCode).toBe(200);
    for (const [method, url] of [['GET', '/api-clients'], ['POST', '/api-clients'], ['POST', '/partners/onboard'], ['GET', '/domain-events']])
      expect((await inject(method, url)).statusCode).toBe(403);
  });
});
