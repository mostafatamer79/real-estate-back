import { BadRequestException, NotFoundException } from '@nestjs/common';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { storeOfferFiles, resolveOfferFile } from './offer-media';

it('stores only supported media and resolves only files attached to this offer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'listing-media-'));
  const id = randomUUID();
  const photo = { mimetype: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') };
  try {
    const [url] = await storeOfferFiles(id, [photo], 'mediaFiles', root);
    const name = url.split('/').at(-1)!;
    const offer = { id, mediaFiles: [url], threeDVideos: [] };
    expect(await readFile(resolveOfferFile(offer, name, root))).toEqual(photo.buffer);
    expect(() => resolveOfferFile(offer, '../' + name, root)).toThrow(NotFoundException);
    expect(() => resolveOfferFile({ ...offer, mediaFiles: [] }, name, root)).toThrow(NotFoundException);
    await expect(storeOfferFiles(id, [photo], 'threeDVideos', root)).rejects.toThrow(BadRequestException);
    await expect(storeOfferFiles(id, [{...photo, buffer: Buffer.from('invalid')}], 'mediaFiles', root))
      .rejects.toThrow(BadRequestException);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
