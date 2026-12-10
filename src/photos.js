// Plant photos: one JPEG file per reading under DATA_DIR/photos/<device_id>/.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_PHOTO_BYTES = 1_500_000;

export class PhotoError extends Error {}

export function createPhotoStore(dataDir) {
  const root = join(dataDir, 'photos');

  return {
    /** Decodes the node's base64 and saves it. Returns the relative file name stored in the reading. */
    save(deviceId, readingId, imageB64) {
      if (typeof imageB64 !== 'string' || imageB64.length === 0) throw new PhotoError('image_b64 must be a non-empty string');
      const bytes = Buffer.from(imageB64, 'base64');
      if (bytes.length > MAX_PHOTO_BYTES) throw new PhotoError('image_b64 is too large');
      // JPEG starts with FF D8 FF. Anything else is not a camera frame.
      if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
        throw new PhotoError('image_b64 is not a JPEG');
      }
      mkdirSync(join(root, deviceId), { recursive: true });
      const name = `${deviceId}/${readingId}.jpg`;
      writeFileSync(join(root, name), bytes);
      return name;
    },
    read(name) {
      return readFileSync(join(root, name));
    },
    remove(names) {
      for (const name of names) rmSync(join(root, name), { force: true });
    },
  };
}
