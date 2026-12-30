import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { oneOf, optionalText, optionalWhole, text } from '../common/input';
import { paged, type PageQuery } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { recordAudit } from './audit';

const TYPES = ['museum', 'gallery', 'university', 'foundation', 'other'] as const;
const PARTNER_SCOPES = ['artworks:read', 'lots:read', 'provenance:read'];
// Everything but key_hash
const CLIENT = {
  id: true, name: true, key_prefix: true, user_id: true, institution_id: true, scopes: true, rate_limit_per_minute: true,
  is_active: true, last_used_at: true, expires_at: true, created_at: true, updated_at: true,
} as const;

/** API keys of external systems. The key itself is returned once and only its hash is stored. */
@Injectable()
export class ApiClientsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: PageQuery) {
    const page = await paged(this.prisma.api_clients, {
      where: { deleted_at: null }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { ...CLIENT, users: { select: { id: true, name: true, email: true } }, institutions: { select: { id: true, name: true } } },
    }, query);
    return { ...page, data: page.data.map(shown) };
  }

  async create(actorId: number, dto: Record<string, any>) {
    const name = text(dto?.name, 'name', 255);
    const fields = clientFields(dto, []);
    const userId = optionalWhole(dto.user_id, 'user_id', 1);
    const institutionId = optionalWhole(dto.institution_id, 'institution_id', 1);
    if (userId && !(await this.prisma.user.findUnique({ where: { id: BigInt(userId) }, select: { id: true } })))
      throw new UnprocessableEntityException('user_id does not exist.');
    if (institutionId && !(await this.prisma.institutions.findFirst({ where: { id: BigInt(institutionId), deleted_at: null }, select: { id: true } })))
      throw new UnprocessableEntityException('institution_id does not exist.');
    return this.prisma.$transaction(async (tx) => {
      const { client, key } = await this.issue(tx, actorId, {
        name, ...fields, user_id: userId && BigInt(userId), institution_id: institutionId && BigInt(institutionId),
      });
      return { data: client, key };
    });
  }

  async revoke(actorId: number, clientId: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.api_clients.updateMany({
        where: { id: BigInt(clientId), deleted_at: null }, data: { is_active: false, deleted_at: now, updated_at: now },
      });
      if (count === 0) throw new NotFoundException(`API client ${clientId} not found`);
      await recordAudit(tx, actorId, 'ApiClient', BigInt(clientId), 'api_client.revoked');
    });
  }

  /** Creates the institution and its key together, or neither. */
  async onboardPartner(actorId: number, dto: Record<string, any>) {
    const name = text(dto?.name, 'name', 255);
    const slug = name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    if (!slug) throw new UnprocessableEntityException('name must have a letter or a digit.');
    const country = optionalText(dto.country_code, 'country_code', 2)?.toUpperCase() ?? null;
    if (country && !/^[A-Z]{2}$/.test(country)) throw new UnprocessableEntityException('country_code must have two letters.');
    const website = optionalText(dto.website_url, 'website_url', 512);
    if (website && !/^https?:\/\/\S+$/i.test(website)) throw new UnprocessableEntityException('website_url must be a web address.');
    const email = optionalText(dto.contact_email, 'contact_email', 255);
    if (email && !/^\S+@\S+$/.test(email)) throw new UnprocessableEntityException('contact_email must be an email address.');
    const type = oneOf(dto.type, 'type', TYPES);
    const fields = clientFields({ rate_limit_per_minute: 60, ...dto }, PARTNER_SCOPES);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const institution = await tx.institutions.create({
          data: { name, slug, type, country_code: country, website_url: website, contact_email: email, is_active: true, created_at: now, updated_at: now },
        });
        const { client, key } = await this.issue(tx, actorId, { name: `${name} API`.slice(0, 255), ...fields, institution_id: institution.id });
        return { institution, api_client: client, api_key: key };
      });
    } catch (err: any) {
      if (err?.code === 'P2002') throw new UnprocessableEntityException('An institution with this name already exists.');
      throw err;
    }
  }

  private async issue(tx: Prisma.TransactionClient, actorId: number, data: Omit<Prisma.api_clientsUncheckedCreateInput, 'key_hash' | 'key_prefix'>) {
    const key = `artk_${randomBytes(20).toString('hex')}`;
    const now = new Date();
    const client = await tx.api_clients.create({
      data: { ...data, key_hash: createHash('sha256').update(key).digest('hex'), key_prefix: key.slice(0, 12), created_at: now, updated_at: now },
      select: CLIENT,
    });
    await recordAudit(tx, actorId, 'ApiClient', client.id, 'api_client.created', { name: client.name, scopes: JSON.parse(client.scopes) });
    return { client: shown(client), key };
  }
}

const shown = <T extends { scopes: string }>(client: T) => ({ ...client, scopes: JSON.parse(client.scopes) as string[] });

function clientFields(dto: Record<string, any>, defaultScopes: string[]) {
  const scopes = dto.scopes ?? defaultScopes;
  if (!Array.isArray(scopes)) throw new UnprocessableEntityException('scopes must be a list.');
  return {
    scopes: JSON.stringify(scopes.map((scope) => text(scope, 'scopes', 64))),
    rate_limit_per_minute: optionalWhole(dto.rate_limit_per_minute, 'rate_limit_per_minute', 1, 1000),
  };
}
