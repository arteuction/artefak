import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { logged } from '../common/activity-log';
import { randomUUID } from 'node:crypto';
import { assertPageFree, isStaffRole } from '../art-lot/lot-rules';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';
import { imageCopies } from './artwork-view';
import { copyKey, FORMATS, readPicture, TooManyPixels, type CopyName } from './artwork-picture';
import { ArtworkService, type Viewer } from './artwork.service';

const TYPES: string[] = Object.values(FORMATS).map((format) => format.type);
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_WAITING = 10;
const LINK_SECONDS = 3600;

/**
 * The image of an artwork. The browser uploads it to `quarantine/`, which nobody can read. When the
 * browser reports it, the file is opened here. Only a real picture gets a place of its own, with
 * copies for the public. Until then the artwork keeps the image that it had.
 */
@Injectable()
export class ArtworkImageService {
  private last: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    private readonly artworks: ArtworkService,
  ) {}

  /** Step 1: an address for one file of this type and size. */
  async presign(idOrSlug: string, user: Viewer, dto: { content_type?: unknown; size_bytes?: unknown }) {
    const artwork = await this.artworks.getEditableArtwork(idOrSlug, user.id, user.role);
    const { content_type: type, size_bytes: size } = dto ?? {};
    if (typeof type !== 'string' || !TYPES.includes(type)) throw new BadRequestException(`content_type must be one of: ${TYPES.join(', ')}`);
    if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > MAX_BYTES)
      throw new BadRequestException(`size_bytes must be the size of the file, at most ${MAX_BYTES} bytes (50 MB)`);
    if (!isStaffRole(user.role)) await this.prisma.$transaction((tx) => assertPageFree(tx, artwork.id, 'picture'));
    const key = `quarantine/${artwork.id}/${randomUUID()}`;
    return { upload_url: await this.s3.presignUpload(key, type, size as number, LINK_SECONDS), key, expires_in: LINK_SECONDS };
  }

  /** Step 2: checks the uploaded file and makes it the image of the artwork. */
  async confirm(idOrSlug: string, user: Viewer, dto: { key?: unknown }) {
    const { id } = await this.artworks.getEditableArtwork(idOrSlug, user.id, user.role);
    const key = String(dto?.key);
    const upload = new RegExp(`^quarantine/${id}/([0-9a-f-]{36})$`).exec(key)?.[1];
    if (!upload) throw new BadRequestException('key must be the one that came with the upload address of this artwork');

    return this.inTurn(async () => {
      const current = await this.prisma.artworks.findUniqueOrThrow({ where: { id }, select: { primary_image_key: true, image_derivatives: true } });
      // The answer to an earlier request may have been lost.
      if (current.primary_image_key?.startsWith(`artworks/${id}/images/${upload}.`)) return confirmed(imageCopies(current.image_derivatives));

      const file = await this.s3.read(key, MAX_BYTES);
      if (!file) throw new UnprocessableEntityException('The image did not arrive. Please upload it again.');
      const picture = await readPicture(file).catch(async (error: Error) => {
        const answer = refusal(error);
        if (answer instanceof UnprocessableEntityException) await this.s3.remove(key).catch(() => undefined);
        throw answer;
      });
      const { type, extension } = FORMATS[picture.format];
      const original = `artworks/${id}/images/${upload}.${extension}`;
      await this.s3.write(original, file, type);
      const copies = await this.storeCopies(original, picture.copies);
      await this.prisma.$transaction(async (db) => {
        if (!isStaffRole(user.role)) await assertPageFree(db, id, 'picture'); // once more: it can be for sale since then
        await logged(db, 'artworks', id, (tx) => tx.artworks.update({
          where: { id },
          data: { primary_image_key: original, primary_image_status: 'confirmed', image_derivatives: JSON.stringify(copies), updated_at: new Date() },
        }));
      }, { isolationLevel: 'ReadCommitted' });
      await this.s3.remove(key).catch(() => undefined); // the storage deletes what stays in quarantine/
      return confirmed(copies);
    });
  }

  /** Makes the copies again, for example for an image that has none yet. */
  async makeCopies(idOrSlug: string, user: Viewer) {
    const { id } = await this.artworks.getEditableArtwork(idOrSlug, user.id, user.role);
    return this.inTurn(async () => {
      const original = await this.confirmedKey(id);
      const file = await this.s3.read(original, MAX_BYTES);
      if (!file) throw new UnprocessableEntityException('The image is not in the storage. Please upload it again.');
      const picture = await readPicture(file).catch((error: Error) => { throw refusal(error); });
      const copies = await this.storeCopies(original, picture.copies);
      // Not if the artist changed the image meanwhile.
      await logged(this.prisma, 'artworks', id, (tx) => tx.artworks.updateMany({ where: { id, primary_image_key: original }, data: { image_derivatives: JSON.stringify(copies), updated_at: new Date() } }));
      return { image_derivatives: copies };
    });
  }

  /** The file as it was uploaded. Only for the artist and the staff: it can say where the photo was taken. */
  async originalUrl(idOrSlug: string, user: Viewer) {
    const { id } = await this.artworks.getEditableArtwork(idOrSlug, user.id, user.role);
    return { url: await this.s3.presignDownload(await this.confirmedKey(id), LINK_SECONDS), expires_in: LINK_SECONDS };
  }

  private async confirmedKey(id: bigint): Promise<string> {
    const artwork = await this.prisma.artworks.findUniqueOrThrow({ where: { id }, select: { primary_image_key: true, primary_image_status: true } });
    if (!artwork.primary_image_key || artwork.primary_image_status !== 'confirmed') throw new NotFoundException('This artwork has no confirmed image');
    return artwork.primary_image_key;
  }

  private async storeCopies(original: string, copies: Record<CopyName, Buffer>): Promise<Record<string, string>> {
    const keys: Record<string, string> = {};
    for (const name of Object.keys(copies) as CopyName[]) {
      keys[name] = copyKey(original, name);
      await this.s3.write(keys[name], copies[name], 'image/webp', 'public, max-age=31536000, immutable');
    }
    return keys;
  }

  /** One picture at a time: a large one needs hundreds of megabytes of memory. */
  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (this.waiting >= MAX_WAITING) throw new ServiceUnavailableException('Many images are being checked now. Please try again in a minute.');
    this.waiting++;
    const turn = this.last.then(work);
    this.last = turn.catch(() => undefined);
    try { return await turn; } finally { this.waiting--; }
  }
}

/** sharp says `timeout: 40% complete`. That is a slow server and not a bad file. */
const refusal = (error: Error) => error.message.startsWith('timeout')
  ? new ServiceUnavailableException('Reading the picture took too long. Please try again later, or upload a smaller one.', { cause: error })
  : new UnprocessableEntityException(
    error instanceof TooManyPixels ? error.message : 'This file is not a JPEG, PNG, WebP or TIFF picture, or it is damaged.', { cause: error });
const confirmed = (copies: Record<string, string> | null) => ({ confirmed: true, status: 'confirmed', image_derivatives: copies });
