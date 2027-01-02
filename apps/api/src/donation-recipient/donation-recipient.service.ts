import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { oneOf, optionalText, text, whole } from '../common/input';
import { filterOf, paged } from '../common/paged';
import { PrismaService } from '../prisma.service';

type Json = Record<string, unknown>;
type Viewer = { role: string } | null;

const LEGAL_TYPES = ['ngo', 'nhi', 'municipality', 'state', 'religious', 'other'] as const;
const BASES = ['ZKPO_ART31_1', 'ZKPO_ART31_3_PATRONAGE', 'ZKPO_ART31_2_NHI_CHILD_TREATMENT', 'ZKPO_ART31_2_ASSISTED_REPRODUCTION'] as const;
const FIELDS = {
  id: true, name: true, eik: true, legal_type: true, eligibility_basis: true, deduction_bps: true, status: true, created_at: true,
} satisfies Prisma.donation_recipientsSelect;
/** Staff also see the account at Stripe that receives the money. */
const STAFF_FIELDS = { ...FIELDS, stripe_account_id: true, updated_at: true } satisfies Prisma.donation_recipientsSelect;
const isStaff = (viewer: Viewer) => viewer?.role === 'admin' || viewer?.role === 'operator';

@Injectable()
export class DonationRecipientService {
  constructor(private readonly prisma: PrismaService) {}

  /** Everybody sees who can receive a donation now. Staff see all, or those with one status. */
  async listRecipients(query: Json = {}, viewer: Viewer = null) {
    const staff = isStaff(viewer);
    return paged(this.prisma.donation_recipients, {
      where: staff ? filterOf(query, 'status', ['active', 'inactive', 'suspended']) : { status: 'active' },
      select: staff ? STAFF_FIELDS : FIELDS, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }, query);
  }

  async getRecipient(id: number, viewer: Viewer = null) {
    const recipient = await this.prisma.donation_recipients.findUnique({ where: { id: BigInt(id) }, select: isStaff(viewer) ? STAFF_FIELDS : FIELDS });
    if (!recipient) throw new NotFoundException(`DonationRecipient ${id} not found`);
    return recipient;
  }

  async createRecipient(dto: Json) {
    const data = {
      name: text(dto?.name, 'name', 200), eik: text(dto.eik, 'eik', 20), legal_type: oneOf(dto.legal_type, 'legal_type', LEGAL_TYPES),
      eligibility_basis: oneOf(dto.eligibility_basis, 'eligibility_basis', BASES), deduction_bps: whole(dto.deduction_bps, 'deduction_bps', 0, 10_000),
      stripe_account_id: optionalText(dto.stripe_account_id, 'stripe_account_id', 100),
      status: dto.status == null || dto.status === '' ? 'active' as const : oneOf(dto.status, 'status', ['active', 'inactive']),
    };
    const now = new Date();
    try {
      return await this.prisma.donation_recipients.create({ data: { ...data, created_at: now, updated_at: now }, select: STAFF_FIELDS });
    } catch (error: any) {
      if (error?.code === 'P2002') throw new UnprocessableEntityException('This eik is already used.');
      throw error;
    }
  }

  /** The eik names the organisation, so it stays. Donations keep the tax data that they were made with. */
  async updateRecipient(id: number, dto: Json) {
    const data = {
      ...(dto?.name !== undefined && { name: text(dto.name, 'name', 200) }),
      ...(dto?.legal_type !== undefined && { legal_type: oneOf(dto.legal_type, 'legal_type', LEGAL_TYPES) }),
      ...(dto?.eligibility_basis !== undefined && { eligibility_basis: oneOf(dto.eligibility_basis, 'eligibility_basis', BASES) }),
      ...(dto?.deduction_bps !== undefined && { deduction_bps: whole(dto.deduction_bps, 'deduction_bps', 0, 10_000) }),
      ...(dto?.stripe_account_id !== undefined && { stripe_account_id: optionalText(dto.stripe_account_id, 'stripe_account_id', 100) }),
      ...(dto?.status !== undefined && { status: oneOf(dto.status, 'status', ['active', 'inactive']) }),
    };
    await this.getRecipient(id);
    return this.prisma.donation_recipients.update({ where: { id: BigInt(id) }, data: { ...data, updated_at: new Date() }, select: STAFF_FIELDS });
  }
}
