import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { oneOf, optionalDay, optionalText, optionalWhole, text, whole } from '../common/input';
import { filterOf, paged, sdgOf } from '../common/paged';
import { byIdOrSlug } from '../common/slug';
import { PrismaService } from '../prisma.service';

const EVIDENCE_TYPES = ['authenticity', 'provenance', 'condition', 'payment', 'donation', 'ownership', 'delivery', 'impact'] as const;

const STATUSES = ['planned', 'active', 'completed', 'paused'] as const;
type Json = Record<string, unknown>;

@Injectable()
export class ImpactProjectService {
  constructor(private readonly prisma: PrismaService) {}

  /** Each number comes from its own table. The amounts of donations or impact events are never added to the funding of a project. */
  async getStats() {
    const [total_projects, active_projects, { _sum: funding }, donors, verified_evidence] = await Promise.all([
      this.prisma.impact_projects.count(),
      this.prisma.impact_projects.count({ where: { status: 'active' } }),
      this.prisma.impact_projects.aggregate({ _sum: { funding_actual_cents: true, funding_target_cents: true } }),
      this.prisma.donations.groupBy({ by: ['donor_id'], where: { status: 'confirmed' } }),
      this.prisma.evidence.count({ where: { verification_status: 'verified' } }),
    ]);
    return {
      total_projects, active_projects, total_funded_cents: funding.funding_actual_cents ?? 0n, total_target_cents: funding.funding_target_cents ?? 0n,
      total_donors: donors.length, verified_evidence,
    };
  }

  /** The numbers beside a project count its evidence and the partners that work on it now. */
  async listProjects(query: Json = {}) {
    const { data, meta } = await paged(this.prisma.impact_projects, {
      where: { ...filterOf(query, 'status', STATUSES), ...sdgOf(query, 'sdg') }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    }, query);
    const ids = { in: data.map((project) => project.id) };
    const [evidence, partners] = await Promise.all([
      this.prisma.evidence.groupBy({ by: ['impact_project_id'], where: { impact_project_id: ids }, _count: true }),
      this.prisma.impact_project_partners.groupBy({ by: ['impact_project_id'], where: { impact_project_id: ids, status: 'active' }, _count: true }),
    ]);
    const count = (rows: { impact_project_id: bigint | null; _count: number }[], id: bigint) => rows.find((row) => row.impact_project_id === id)?._count ?? 0;
    return { data: data.map((project) => ({ ...project, evidence_count: count(evidence, project.id), active_partners_count: count(partners, project.id) })), meta };
  }

  /** Public: the project and who works on it. Its evidence has a list of its own. */
  async showProject(key: string) {
    const project = await this.getProject(key);
    const active_partners = await this.prisma.impact_project_partners.findMany({
      where: { impact_project_id: project.id, status: 'active' }, orderBy: { id: 'asc' },
      select: { id: true, organization_name: true, organization_type: true, role: true, url: true, started_on: true, ended_on: true },
    });
    return { ...project, active_partners };
  }

  async createProject(dto: Json) {
    const data = {
      ...projectFields(dto), title: text(dto?.title, 'title', 200), slug: text(dto.slug, 'slug', 200), sdg_number: whole(dto.sdg_number, 'sdg_number', 1, 17),
    };
    if (/^\d+$/.test(data.slug)) throw new UnprocessableEntityException('slug must not be only digits.'); // it would be read as an id
    inOrder(data.starts_on, data.ends_on);
    const now = new Date();
    try {
      return await this.prisma.impact_projects.create({ data: { status: 'planned', ...data, funding_actual_cents: 0n, currency: 'EUR', created_at: now, updated_at: now } });
    } catch (error: any) {
      if (error?.code === 'P2002') throw new UnprocessableEntityException('This slug is already used.');
      throw error;
    }
  }

  async updateProject(key: string, dto: Json) {
    const data = {
      ...projectFields(dto),
      ...(dto?.title !== undefined && { title: text(dto.title, 'title', 200) }), ...(dto?.sdg_number !== undefined && { sdg_number: whole(dto.sdg_number, 'sdg_number', 1, 17) }),
    };
    const project = await this.getProject(key);
    if (data.starts_on !== undefined || data.ends_on !== undefined)
      inOrder(data.starts_on === undefined ? project.starts_on : data.starts_on, data.ends_on === undefined ? project.ends_on : data.ends_on);
    return this.prisma.impact_projects.update({ where: { id: project.id }, data: { ...data, updated_at: new Date() } });
  }

  /** Public. Where a document is stored stays with staff. */
  async listEvidence(idOrSlug: string, page = 1) {
    const { id } = await this.getProject(idOrSlug);
    return paged(this.prisma.evidence, {
      where: { impact_project_id: id }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true, impact_project_id: true, type: true, subtype: true, issuer: true, issued_at: true, verification_status: true, verified_at: true, created_at: true },
    }, { page });
  }

  async addEvidence(idOrSlug: string, dto: Json) {
    const data = {
      type: oneOf(dto?.type, 'type', EVIDENCE_TYPES),
      subtype: optionalText(dto.subtype, 'subtype', 60), document_path: optionalText(dto.document_path, 'document_path', 500),
      document_mime: optionalText(dto.document_mime, 'document_mime', 100), issuer: optionalText(dto.issuer, 'issuer', 200),
      issued_at: optionalDay(dto.issued_at, 'issued_at'), notes: optionalText(dto.notes, 'notes', 10_000),
    };
    const { id } = await this.getProject(idOrSlug);
    const now = new Date();
    return this.prisma.evidence.create({ data: {
      ...data, subject_type: 'App\\Models\\ImpactProject', subject_id: id, impact_project_id: id, verification_status: 'pending', created_at: now, updated_at: now,
    } });
  }

  private async getProject(key: string) {
    const project = await this.prisma.impact_projects.findFirst({ where: byIdOrSlug(key) });
    if (!project) throw new NotFoundException(`ImpactProject "${key}" not found`);
    return project;
  }
}

/** The fields that were sent and that may be empty. Nobody sets the money that was collected by hand. */
function projectFields(dto: Json = {}) {
  const data: { description?: string | null; funding_target_cents?: bigint | null; status?: string; starts_on?: Date | null; ends_on?: Date | null } = {};
  if (dto?.description !== undefined) data.description = optionalText(dto.description, 'description', 15_000); // TEXT holds 65535 bytes
  if (dto?.funding_target_cents !== undefined) {
    const cents = optionalWhole(dto.funding_target_cents, 'funding_target_cents', 0);
    data.funding_target_cents = cents === null ? null : BigInt(cents);
  }
  if (dto?.status !== undefined) data.status = oneOf(dto.status, 'status', STATUSES);
  if (dto?.starts_on !== undefined) data.starts_on = optionalDay(dto.starts_on, 'starts_on');
  if (dto?.ends_on !== undefined) data.ends_on = optionalDay(dto.ends_on, 'ends_on');
  return data satisfies Prisma.impact_projectsUncheckedUpdateInput;
}

function inOrder(start?: Date | null, end?: Date | null): void {
  if (start && end && end < start) throw new UnprocessableEntityException('ends_on must not be before starts_on.');
}
