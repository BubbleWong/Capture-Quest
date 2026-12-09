import { createJobHandlers, decodePhoto, JobError } from '../server/jobHandlers.js';
import { createLlm } from '../server/llm.js';
import { readLimitedBody } from '../server/localWorkerHttp.js';
import { requestSpeechAudio, speechCacheKey } from '../server/speech.js';
import { loadCloudPrompt } from './prompts.js';

const audioPrefix = '/media/audio/';
const audioCacheControl = 'public, max-age=31536000, immutable';
const audioKey = /^tts\/[a-z0-9._-]{1,80}\/[A-Z0-9-]{1,40}\/[\p{L}\p{N}\p{M}-]{1,72}-[a-f0-9]{12}\.(wav|mp3)$/u;
const maximumPhotoBytes = 512 * 1024;
const maximumPixels = 4 * 1024 * 1024;

function invalidPhoto() {
  return new JobError('INVALID_PHOTO', 'The photo cannot be decoded safely.');
}

function animatedPng(bytes) {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const name = bytes.toString('ascii', offset + 4, offset + 8);
    if (name === 'acTL') return true;
    if (name === 'IDAT') return false;
    offset += 12 + length;
  }
  throw invalidPhoto();
}

// Images' re-encoding applies orientation but does not expose metadata=none.
// Strip application segments and comments before sending the JPEG to inference.
export function stripJpegMetadata(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalidPhoto();
  const chunks = [];
  let keepFrom = 0;
  let scan = false;
  let sawScan = false;
  let offset = 2;
  while (offset < bytes.length) {
    const start = scan ? bytes.indexOf(0xff, offset) : offset;
    if (start < 0 || bytes[start] !== 0xff) break;
    let codeAt = start + 1;
    while (bytes[codeAt] === 0xff) codeAt += 1;
    const marker = bytes[codeAt];
    const payload = codeAt + 1;
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      offset = payload;
      continue;
    }
    if (marker === 0xd9 && sawScan) {
      chunks.push(bytes.subarray(keepFrom, payload));
      return Buffer.concat(chunks);
    }
    if (marker === 0 || marker === 0xd8 || marker === 0xd9 ||
        marker === 1 || (marker >= 0xd0 && marker <= 0xd7) ||
        payload + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(payload);
    offset = payload + length;
    if (length < 2 || offset > bytes.length) break;
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      chunks.push(bytes.subarray(keepFrom, start));
      keepFrom = offset;
    }
    scan = marker === 0xda;
    if (scan) sawScan = true;
  }
  throw invalidPhoto();
}

export async function prepareCloudPhoto(images, dataUrl) {
  const { bytes, mime } = decodePhoto(dataUrl);
  if (mime === 'image/png' && animatedPng(bytes)) throw invalidPhoto();
  if (!images) {
    throw new JobError('IMAGE_SERVICE_UNAVAILABLE', 'Photo processing is unavailable.', true);
  }

  const stream = () => new Blob([bytes]).stream();
  let info;
  try {
    info = await images.info(stream());
  } catch {
    throw new JobError('IMAGE_SERVICE_UNAVAILABLE', 'Photo inspection failed.', true);
  }
  const format = String(info.format || '').replace(/^image\//, '');
  if (!['jpeg', 'png'].includes(format) || `image/${format}` !== mime ||
      !Number.isInteger(info.width) || !Number.isInteger(info.height) ||
      info.width < 1 || info.height < 1 || info.width > 2048 || info.height > 2048 ||
      info.width * info.height > maximumPixels) {
    throw invalidPhoto();
  }

  let output;
  try {
    output = (await images.input(stream())
      .transform({ width: 640, height: 640, fit: 'scale-down' })
      .output({ format: 'image/jpeg', quality: 70, anim: false })).response();
    if (!output.ok || output.headers.get('Content-Type') !== 'image/jpeg') {
      await output.body?.cancel();
      throw new Error('Invalid image conversion response.');
    }
    const safe = stripJpegMetadata(Buffer.from(await readLimitedBody(output, maximumPhotoBytes)));
    return `data:image/jpeg;base64,${safe.toString('base64')}`;
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('IMAGE_SERVICE_UNAVAILABLE', 'Photo processing failed.', true);
  }
}

export function createCloudArchive(db) {
  return {
    enabled: Boolean(db),
    async saveGameResult({ resultId, endedAt, roundsPlayed, winner, players }) {
      const writeNonce = crypto.randomUUID();
      // The write nonce gates the score insert on this transaction winning the ID.
      const game = db.prepare(`
        INSERT INTO games
          (id, ended_at, rounds_played, winner_id, winner_name, ingest_nonce)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
      `).bind(resultId, endedAt, roundsPlayed, winner?.id || null,
        winner?.username || winner?.name || null, writeNonce);
      const scores = db.prepare(`
        INSERT INTO game_scores
          (game_id, player_id, player_name, score, team_id, team_name, is_owner)
        SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.username'),
               json_extract(value, '$.score'), json_extract(value, '$.teamId'),
               json_extract(value, '$.teamName'), json_extract(value, '$.isOwner')
        FROM json_each(?)
        WHERE EXISTS (SELECT 1 FROM games WHERE id = ? AND ingest_nonce = ?)
      `).bind(resultId, JSON.stringify(players), resultId, writeNonce);
      const result = await db.batch([game, scores]);
      if (result.length !== 2 || result.some((entry) => !entry.success)) {
        throw new JobError('STORAGE_UNAVAILABLE', 'Result storage is unavailable.', true);
      }
    }
  };
}

export function createR2AudioCache(bucket, openRouter) {
  return {
    async prepareAudio(input) {
      if (!bucket || !openRouter.apiKey || !openRouter.ttsModel) return '';
      const key = speechCacheKey(openRouter, input);
      if (!audioKey.test(key)) return '';
      if (!(await bucket.head(key))) {
        const { buffer, contentType } = await requestSpeechAudio(openRouter, input);
        await bucket.put(key, buffer, { httpMetadata: { contentType } });
      }
      return audioPrefix + key.split('/').map(encodeURIComponent).join('/');
    }
  };
}

function requestedRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size <= 0) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start > end || start >= size) return null;
  return { offset: start, length: end - start + 1 };
}

export async function serveCloudAudio(request, env) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith(audioPrefix)) return new Response(null, { status: 404 });
  let key;
  try { key = decodeURIComponent(pathname.slice(audioPrefix.length)); }
  catch { return new Response(null, { status: 404 }); }
  if (!audioKey.test(key) || !env.AUDIO) return new Response(null, { status: 404 });

  const rangeHeader = request.method === 'GET' ? request.headers.get('Range') : null;
  const metadata = request.method === 'HEAD' || rangeHeader ? await env.AUDIO.head(key) : null;
  if ((request.method === 'HEAD' || rangeHeader) && !metadata) {
    return new Response(null, { status: 404 });
  }
  const range = rangeHeader ? requestedRange(rangeHeader, metadata.size) : null;
  if (rangeHeader && !range) {
    return new Response(null, {
      status: 416, headers: { 'Content-Range': `bytes */${metadata.size}` }
    });
  }
  const object = request.method === 'HEAD' ? metadata : await env.AUDIO.get(key, range ? { range } : {});
  if (!object) return new Response(null, { status: 404 });

  const headers = new Headers({
    'Content-Type': key.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg',
    'Cache-Control': audioCacheControl,
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(range?.length ?? object.size),
    'ETag': object.httpEtag
  });
  if (range) {
    headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
  }
  return new Response(request.method === 'HEAD' ? null : object.body, {
    headers, status: range ? 206 : 200
  });
}

export function createCloudJobHandlers(env) {
  const model = env.OPENROUTER_MODEL || 'openai/gpt-6.1-terra';
  const openRouter = {
    apiKey: env.OPENROUTER_API_KEY,
    model,
    visionModel: env.OPENROUTER_VISION_MODEL || model,
    ttsModel: env.OPENROUTER_TTS_MODEL || 'google/gemini-3.1-flash-tts-preview',
    ttsVoice: env.OPENROUTER_TTS_VOICE || 'Kore',
    ttsResponseFormat: env.OPENROUTER_TTS_RESPONSE_FORMAT || 'pcm',
    requestTimeoutMs: env.OPENROUTER_TIMEOUT_MS,
    baseUrl: 'https://openrouter.ai/api/v1'
  };
  return createJobHandlers({
    llm: createLlm({ mode: 'production', publicBaseUrl: env.PUBLIC_BASE_URL, openRouter },
      console, { loadPrompt: loadCloudPrompt }),
    audioCache: createR2AudioCache(env.AUDIO, openRouter),
    database: createCloudArchive(env.ARCHIVE),
    validateImage: (dataUrl) => prepareCloudPhoto(env.IMAGES, dataUrl)
  });
}
