import { cleanLanguageCode, requestSpeechAudio, speechCacheKey } from "./speech.js";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";

export { speechLanguageCode, speechPromptForItem, speechRequestBody } from "./speech.js";

function encodeKey(key) {
  return key.split("/").map((part) => encodeURIComponent(part)).join("/");
}

function publicObjectUrl(storage, key) {
  const bucket = String(storage.bucket || "").trim();
  const publicBaseUrl = String(storage.publicBaseUrl || "").trim();
  if (publicBaseUrl) return `${publicBaseUrl.replace(/\/$/, "")}/${encodeKey(key)}`;
  return `${String(storage.endpointUrl || "").replace(/\/$/, "")}/${encodeURIComponent(bucket)}/${encodeKey(key)}`;
}

function isNotFound(error) {
  return (
    error?.$metadata?.httpStatusCode === 404 ||
    error?.name === "NotFound" ||
    error?.name === "NoSuchKey" ||
    error?.name === "NoSuchBucket"
  );
}

function isForbidden(error) {
  return error?.$metadata?.httpStatusCode === 403 || error?.name === "Forbidden" || error?.name === "AccessDenied";
}

function isBucketAlreadyOwned(error) {
  return error?.name === "BucketAlreadyOwnedByYou" || error?.name === "BucketAlreadyExists";
}

function isAclUnsupported(error) {
  return (
    error?.name === "AccessControlListNotSupported" ||
    error?.name === "NotImplemented" ||
    /acl/i.test(String(error?.message || "")) && /not|unsupported|disabled/i.test(String(error?.message || ""))
  );
}

export function createChallengeAudioCache(config, { s3Client: suppliedS3Client } = {}) {
  const openRouter = config.openRouter || {};
  const storage = config.s3 || {};
  const enabled = Boolean(
    openRouter.apiKey &&
      openRouter.ttsModel &&
      storage.enabled &&
      storage.endpointUrl &&
      storage.accessKeyId &&
      storage.secretAccessKey &&
      storage.bucket
  );

  if (!enabled) {
    return {
      enabled: false,
      async prepareAudio() {
        return "";
      }
    };
  }

  const s3Client = suppliedS3Client || new S3Client({
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 3000, requestTimeout: 8000 },
    region: storage.region || "us-east-1",
    endpoint: storage.endpointUrl,
    forcePathStyle: storage.forcePathStyle !== false,
    credentials: {
      accessKeyId: storage.accessKeyId,
      secretAccessKey: storage.secretAccessKey
    }
  });
  const sendS3 = (command) => s3Client.send(command, {
    abortSignal: AbortSignal.timeout(10000)
  });
  let ensureBucketPromise = null;

  async function ensureBucket() {
    if (ensureBucketPromise) return ensureBucketPromise;
    ensureBucketPromise = (async () => {
      try {
        await sendS3(new HeadBucketCommand({ Bucket: storage.bucket }));
        return;
      } catch (error) {
        if (isForbidden(error)) return;
        if (!isNotFound(error)) throw error;
      }
      if (config.mode === "production" || storage.createBucket !== true) {
        throw new Error("The configured audio bucket does not exist.");
      }

      const createInput = { Bucket: storage.bucket };
      if (storage.region && storage.region !== "us-east-1") {
        createInput.CreateBucketConfiguration = { LocationConstraint: storage.region };
      }

      try {
        await sendS3(new CreateBucketCommand(createInput));
      } catch (error) {
        if (!isBucketAlreadyOwned(error)) throw error;
      }
    })().catch((error) => {
      ensureBucketPromise = null;
      throw error;
    });
    return ensureBucketPromise;
  }

  async function publicObjectExists(url) {
    try {
      const response = await fetch(url, {
        method: "HEAD", signal: AbortSignal.timeout(5000)
      });
      if (response.ok) return true;
      if (response.status === 403 || response.status === 404) return false;
    } catch {
      return false;
    }
    return false;
  }

  async function objectExists(key, url) {
    await ensureBucket();
    try {
      await sendS3(new HeadObjectCommand({ Bucket: storage.bucket, Key: key }));
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      if (isForbidden(error)) return publicObjectExists(url);
      throw error;
    }
  }

  async function uploadObject(key, body, contentType) {
    await ensureBucket();
    const input = {
      Bucket: storage.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000, immutable",
      ACL: storage.acl || "public-read"
    };

    try {
      await sendS3(new PutObjectCommand(input));
    } catch (error) {
      if (!isAclUnsupported(error)) throw error;
      const { ACL: _acl, ...inputWithoutAcl } = input;
      await sendS3(new PutObjectCommand(inputWithoutAcl));
    }
  }

  return {
    enabled: true,
    async prepareAudio({ item, languageCode, languageName }) {
      const cleanItem = String(item || "").trim();
      if (!cleanItem) return "";

      const code = cleanLanguageCode(languageCode);
      const key = speechCacheKey(openRouter, { item: cleanItem, languageCode: code });
      const url = publicObjectUrl(storage, key);

      if (await objectExists(key, url)) return url;

      const audio = await requestSpeechAudio(openRouter, { item: cleanItem, languageCode: code, languageName });
      await uploadObject(key, audio.buffer, audio.contentType);
      return url;
    }
  };
}
