import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { recordAudit } from '../admin/audit';
import type { AuthenticatedUser } from '../auth/auth.types';
import { optionalText, optionalUrl, text } from '../common/input';
import { containing, filterOf, paged, searchText, type PageQuery } from '../common/paged';
import { PrismaService } from '../prisma.service';
import { appendDomainEvent } from '../settlement/append-domain-event';

type Json = Record<string, unknown>;
const STATUSES = ['draft', 'submitted', 'under_review', 'approved', 'rejected'] as const;
/** Waits for the staff. */
const OPEN = ['submitted', 'under_review'] as const;
const FIELDS = {
  id: true, status: true, id_document_path: true, portfolio_url: true, motivation: true, review_note: true, reviewed_at: true, version: true, created_at: true, artist_profile_id: true,
  artist_profiles: { select: {
    id: true, display_name: true, slug: true, status: true, bio: true, website: true, instagram_handle: true,
    users_artist_profiles_user_idTousers: { select: { id: true, name: true, email: true, role: true, email_verified_at: true } },
  } },
} satisfies Prisma.artist_applicationsSelect;

const isStaff = (user: AuthenticatedUser) => user.role === 'admin' || user.role === 'operator';
const refuse = (message: string): never => { throw new UnprocessableEntityException(message); };

/** Nobody gets the path of an identity document. Whoever sees the application learns whether there is one. */
function view({ id_document_path, artist_profiles: { users_artist_profiles_user_idTousers: user, ...artist_profile }, ...application }: Prisma.artist_applicationsGetPayload<{ select: typeof FIELDS }>) {
  return { ...application, has_id_document: id_document_path !== null, artist_profile: { ...artist_profile, user } };
}

/** How somebody becomes an artist: they describe themselves, send an application, and the staff decides. */
@Injectable()
export class ArtistApplicationService {
  constructor(private readonly prisma: PrismaService) {}

  /** The staff sees all, everybody else their own. */
  async listApplications(user: AuthenticatedUser, query: PageQuery & Json = {}) {
    const q = isStaff(user) ? searchText(query) : null;
    const page = await paged<Parameters<typeof view>[0]>(this.prisma.artist_applications, {
      where: {
        ...filterOf(query, 'status', STATUSES),
        ...(isStaff(user) ? {} : { artist_profiles: { user_id: BigInt(user.id) } }),
        ...(q ? { artist_profiles: { OR: [
          { display_name: containing(q) }, { users_artist_profiles_user_idTousers: { OR: [{ name: containing(q) }, { email: containing(q) }] } },
        ] } } : {}),
      },
      select: FIELDS, orderBy: { id: 'desc' },
    }, query);
    return { ...page, data: page.data.map(view) };
  }

  async getApplication(id: number, user: AuthenticatedUser) {
    const application = await this.prisma.artist_applications.findUnique({ where: { id: BigInt(id) }, select: FIELDS });
    if (!application) throw new NotFoundException(`Application ${id} not found`);
    const found = view(application);
    if (!isStaff(user) && Number(found.artist_profile.user.id) !== user.id) throw new ForbiddenException('Access denied');
    return found;
  }

  /** Again after a refusal. One application waits at a time. */
  async createApplication(userId: number, dto: Json = {}) {
    if (dto?.id_document_path != null) refuse('id_document_path: identity documents cannot be sent here.');
    const fields = { portfolio_url: optionalUrl(dto?.portfolio_url, 'portfolio_url'), motivation: optionalText(dto?.motivation, 'motivation', 5000) };
    return this.prisma.$transaction(async (tx) => {
      const profile = await this.lockProfile(tx, { user_id: BigInt(userId) });
      if (!profile) return refuse('Please create your artist profile before you send an application.');
      if (profile.status === 'approved') refuse('Your application has already been approved.');
      if (profile.status === 'suspended') refuse('Your artist profile is suspended. Please write to us.');
      const { _max: { version } } = await tx.artist_applications.aggregate({ where: { artist_profile_id: profile.id }, _max: { version: true } });
      if (await tx.artist_applications.count({ where: { artist_profile_id: profile.id, status: { in: [...OPEN] } } })) refuse('Your application is already waiting for an answer.');

      const now = new Date();
      const application = await tx.artist_applications.create({
        data: { artist_profile_id: profile.id, ...fields, status: 'submitted', version: (version ?? 0) + 1, created_at: now, updated_at: now }, select: FIELDS,
      });
      await tx.artist_profiles.update({ where: { id: profile.id }, data: { status: 'under_review', updated_at: now } });
      await recordAudit(tx, userId, 'ArtistApplication', application.id, 'application.submitted', { version: application.version });
      return this.read(tx, application.id);
    }, { isolationLevel: 'ReadCommitted' });
  }

  /**
   * An approval makes the profile public. A buyer becomes an artist, who can add works. Other roles stay as they are.
   * The answer counts for everything that this person has sent. An old application of somebody who was
   * already approved is only closed.
   */
  async reviewApplication(id: number, reviewer: AuthenticatedUser, decision: 'approved' | 'rejected', note?: unknown) {
    const review_note = decision === 'rejected' ? text(note, 'note', 2000) : optionalText(note, 'note', 2000);
    return this.prisma.$transaction(async (tx) => {
      const application = await tx.artist_applications.findUnique({ where: { id: BigInt(id) }, select: { artist_profile_id: true } });
      if (!application) throw new NotFoundException(`Application ${id} not found`);
      const profile = (await this.lockProfile(tx, { id: application.artist_profile_id })) ?? refuse('This artist profile was deleted.');
      if (Number(profile.user_id) === reviewer.id) throw new ForbiddenException('Nobody decides about their own application.');
      const { status } = await tx.artist_applications.findUniqueOrThrow({ where: { id: BigInt(id) }, select: { status: true } });
      if (!(OPEN as readonly string[]).includes(status)) refuse(`Cannot review application in status [${status}].`);
      if (profile.status === 'suspended' && decision === 'approved') refuse('This artist profile is suspended.');

      const now = new Date();
      const review = { reviewed_by: BigInt(reviewer.id), reviewed_at: now, review_note, updated_at: now };
      await tx.artist_applications.updateMany({ where: { artist_profile_id: profile.id, status: { in: [...OPEN] } }, data: { status: decision, ...review } });
      if (profile.status === 'approved') {
        await recordAudit(tx, reviewer.id, 'ArtistApplication', BigInt(id), 'application.closed', { status: decision });
        return this.read(tx, BigInt(id));
      }
      await tx.artist_profiles.update({ where: { id: profile.id }, data: { ...(profile.status === 'suspended' ? {} : { status: decision }), ...review } });
      await recordAudit(tx, reviewer.id, 'ArtistProfile', profile.id, `artist.${decision}`, { application_id: id }); // the reason is in the application, where an erasure finds it
      if (decision === 'approved') {
        const { count } = await tx.user.updateMany({ where: { id: profile.user_id, role: 'buyer' }, data: { role: 'artist', updated_at: now } });
        if (count > 0) await recordAudit(tx, reviewer.id, 'User', profile.user_id, 'user.role_changed', { from: 'buyer', to: 'artist', application_id: id });
      }
      await appendDomainEvent(tx, {
        aggregateType: 'ArtistApplication', aggregateId: BigInt(id), eventType: `artist_application.${decision}`, payload: {}, idempotencyKey: `artist_application.reviewed:${id}`,
      });
      return this.read(tx, BigInt(id));
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async read(tx: Prisma.TransactionClient, id: bigint) {
    return view(await tx.artist_applications.findUniqueOrThrow({ where: { id }, select: FIELDS }));
  }

  /** Everything about the applications of one person waits here for each other. */
  private async lockProfile(tx: Prisma.TransactionClient, where: { id: bigint } | { user_id: bigint }) {
    const found = await tx.artist_profiles.findUnique({ where, select: { id: true } });
    if (!found) return null;
    await tx.$queryRaw`SELECT id FROM artist_profiles WHERE id = ${found.id} FOR UPDATE`;
    return tx.artist_profiles.findFirst({ where: { id: found.id, deleted_at: null }, select: { id: true, user_id: true, status: true } });
  }
}
