import { BadRequestException, NotFoundException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Offer } from './offer-entity';

type Upload = Pick<Express.Multer.File, 'mimetype' | 'buffer'>;
export type MediaField = 'mediaFiles' | 'threeDVideos';
const storage = () => join(process.cwd(), 'uploads', 'offers');

function extension({ buffer, mimetype }: Upload, field: MediaField): string {
  if (field === 'mediaFiles') {
    if (mimetype === 'image/jpeg' && buffer.toString('hex', 0, 3) === 'ffd8ff') return 'jpg';
    if (mimetype === 'image/png' && buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'png';
    if (mimetype === 'image/webp' && buffer.toString('ascii', 0, 4) === 'RIFF'
      && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  } else {
    if (mimetype === 'video/mp4' && buffer.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
    if (mimetype === 'video/webm' && buffer.toString('hex', 0, 4) === '1a45dfa3') return 'webm';
  }
  throw new BadRequestException('Expected JPEG, PNG or WebP images or MP4 or WebM videos');
}

export async function storeOfferFiles(id: string, files: Upload[], field: MediaField, root = storage()) {
  if (!isUUID(id) || !files?.length) throw new BadRequestException('Missing offer or files');
  const names = files.map(file => randomUUID() + '.' + extension(file, field));
  const directory = join(root, id);
  await mkdir(directory, { recursive: true });
  for (const [index, name] of names.entries()) {
    await writeFile(join(directory, name), files[index].buffer, { flag: 'wx' });
  }
  return names.map(name => `/api/offers/${id}/media/${name}`);
}

// Files stay outside the static mount. Access follows the listing, including a later suspension.
export function resolveOfferFile(offer: Pick<Offer, 'id' | 'mediaFiles' | 'threeDVideos'>, name: string, root = storage()) {
  const url = `/api/offers/${offer.id}/media/${name}`;
  if (!isUUID(offer.id) || !/^[a-f0-9-]{36}\.(jpg|png|webp|mp4|webm)$/.test(name)
    || !(offer.mediaFiles?.includes(url) || offer.threeDVideos?.includes(url))) {
    throw new NotFoundException('Media not found');
  }
  return join(root, offer.id, name);
}
