import { createJobHandlers as createHandlers, decodePhoto, JobError } from './jobHandlers.js';
export { executeJob, JobError } from './jobHandlers.js';

const maximumPhotoBytes = 512 * 1024;
const maximumPixels = 4 * 1024 * 1024;

export async function validatePhoto(dataUrl, imageFactory) {
  const { bytes } = decodePhoto(dataUrl);
  try {
    const createImage = imageFactory || (await import('sharp')).default;
    const image = createImage(bytes, {
      limitInputPixels: maximumPixels,
      failOn: 'error',
      animated: false
    });
    const metadata = await image.metadata();
    if (!['jpeg', 'png'].includes(metadata.format) ||
        !metadata.width || !metadata.height ||
        metadata.width > 2048 || metadata.height > 2048 ||
        metadata.width * metadata.height > maximumPixels ||
        (metadata.pages || 1) > 1) {
      throw new Error('Invalid dimensions.');
    }
    // Re-encoding fully decodes the image and removes embedded metadata before
    // it reaches the vision provider. The client-side checks are not trusted.
    const safe = await image.rotate().resize({
      width: 640, height: 640, fit: 'inside', withoutEnlargement: true
    }).jpeg({ quality: 70 }).toBuffer();
    if (safe.length > maximumPhotoBytes) throw new Error('Invalid image size.');
    return `data:image/jpeg;base64,${safe.toString('base64')}`;
  } catch {
    throw new JobError('INVALID_PHOTO', 'The photo cannot be decoded safely.');
  }
}

export function createJobHandlers({ imageFactory, ...options }) {
  return createHandlers({
    ...options,
    validateImage: (dataUrl) => validatePhoto(dataUrl, imageFactory)
  });
}
