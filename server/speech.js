import crypto from "node:crypto";
import { readLimitedBody, requestTimeout } from "./localWorkerHttp.js";

const languageSpeechCodes = new Map([
  ["ar", "ar-SA"],
  ["zh-hans-yue", "yue-HK"],
  ["zh-hans-cmn", "cmn-CN"],
  ["zh-hant-yue", "yue-HK"],
  ["zh-hant-cmn", "cmn-TW"],
  ["en", "en-US"],
  ["fr", "fr-FR"],
  ["de", "de-DE"],
  ["hi", "hi-IN"],
  ["it", "it-IT"],
  ["ja", "ja-JP"],
  ["ko", "ko-KR"],
  ["pt", "pt-BR"],
  ["ru", "ru-RU"],
  ["es", "es-ES"],
  ["zh", "cmn-CN"],
  ["zh-hant", "cmn-TW"],
  ["zh-hans-cn-cmn", "cmn-CN"],
  ["zh-hans-cn-yue", "yue-HK"],
  ["zh-hant-tw-cmn", "cmn-TW"],
  ["zh-hant-hk-yue", "yue-HK"]
]);

export function cleanLanguageCode(value) {
  const code = String(value || "").trim().toLowerCase();
  return /^[a-z0-9-]{1,40}$/.test(code) ? code : "en";
}

export function speechLanguageCode(value) {
  return languageSpeechCodes.get(cleanLanguageCode(value)) || "en-US";
}

function cleanResponseFormat(value) {
  return String(value || "mp3").trim().toLowerCase() === "pcm" ? "pcm" : "mp3";
}

function contentTypeForFormat(format) {
  return format === "pcm" ? "audio/wav" : "audio/mpeg";
}

function extensionForFormat(format) {
  return format === "pcm" ? "wav" : "mp3";
}

export function speechPromptForItem({ item, languageCode, languageName }) {
  const cleanItem = String(item || "").trim();
  const cleanLanguageName = String(languageName || "").trim();
  const fallbackLanguage = speechLanguageCode(languageCode);
  const spokenLanguage = cleanLanguageName || fallbackLanguage || "the selected language";
  return [
    `Pronounce this object phrase in ${spokenLanguage}.`,
    "Say only the object phrase. Do not translate it, spell it, or add extra words.",
    `Object phrase: ${cleanItem}`
  ].join(" ");
}

export function speechRequestBody({ openRouter, item, languageCode, languageName, responseFormat }) {
  return {
    model: openRouter.ttsModel,
    input: speechPromptForItem({ item, languageCode, languageName }),
    voice: openRouter.ttsVoice || "Kore",
    response_format: responseFormat
  };
}

function wavFromPcm(pcmBuffer, { sampleRate = 24000, channels = 1, bitsPerSample = 16 } = {}) {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function modelPathPart(model) {
  return String(model || "tts")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "tts";
}

function slugPart(value) {
  const slug = String(value || "")
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} -]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return slug || "object";
}

export function speechCacheKey(openRouter, { item, languageCode }) {
  const cleanItem = String(item || "").trim();
  if (!cleanItem) return "";

  const code = cleanLanguageCode(languageCode);
  const responseFormat = cleanResponseFormat(openRouter.ttsResponseFormat);
  const hash = crypto
    .createHash("sha1")
    .update(`${openRouter.ttsModel}|${openRouter.ttsVoice}|${responseFormat}|${code}|${cleanItem}`)
    .digest("hex")
    .slice(0, 12);
  return [
    "tts",
    modelPathPart(openRouter.ttsModel),
    code.toUpperCase(),
    `${slugPart(cleanItem)}-${hash}.${extensionForFormat(responseFormat)}`
  ].join("/");
}

export async function requestSpeechAudio(openRouter, { item, languageCode, languageName }) {
  const responseFormat = cleanResponseFormat(openRouter.ttsResponseFormat);
  const baseUrl = String(openRouter.baseUrl || "https://openrouter.ai/api/v1").replace(/\/$/, "");
  const body = speechRequestBody({ openRouter, item, languageCode, languageName, responseFormat });
  const response = await fetch(`${baseUrl}/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${openRouter.apiKey}`,
      "Content-Type": "application/json",
      // The speech route rejects HTTP-Referer; retain X-Title attribution.
      "X-Title": openRouter.appTitle || "Capture Quest"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeout(openRouter.requestTimeoutMs))
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`OpenRouter TTS request failed: HTTP ${response.status}.`);
  }

  if (responseFormat === "pcm") {
    const [mime, ...parameters] = String(response.headers.get("content-type") || "")
      .toLowerCase().split(";").map((part) => part.trim());
    const attributes = new Map(parameters.map((part) => {
      const [name, value] = part.split("=");
      return [name?.trim(), value?.trim().replace(/^"|"$/g, "")];
    }));
    if (mime !== "audio/pcm" || attributes.get("rate") !== "24000" ||
        attributes.get("channels") !== "1") {
      await response.body?.cancel();
      throw new Error("OpenRouter TTS returned an unsupported PCM format.");
    }
  }
  let buffer = Buffer.from(await readLimitedBody(response, 8 * 1024 * 1024));
  if (buffer.length < 16) throw new Error("OpenRouter TTS returned an empty audio file.");
  if (responseFormat === "pcm") {
    if (buffer.length % 2 !== 0) throw new Error("OpenRouter TTS returned invalid PCM samples.");
    buffer = wavFromPcm(buffer);
  }
  return {
    buffer,
    contentType: contentTypeForFormat(responseFormat)
  };
}
