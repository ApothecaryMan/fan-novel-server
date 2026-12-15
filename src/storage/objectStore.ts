import crypto from 'crypto';
import path from 'path';
import { getEnv, getWorkerBinding, isWorkersRuntime } from '../config/env.js';

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const KEY_RE = /^(covers|avatars|banners)\/[\w.\-]+\.(png|jpg|jpeg|webp|gif)$/i;
const COMMENT_KEY_RE = /^comments\/[\w-]+\/[\w.\-]+\.(png|jpg|jpeg|webp|gif|mp4|aac|ogg|webm)$/i;
const REL_URL_RE = /^\/uploads\/(covers|avatars|banners)\/([\w.\-]+\.(png|jpg|jpeg|webp|gif))$/i;
const UUID_FILENAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|webp|gif)$/i;

function isOwnedKey(key: string): boolean {
  return KEY_RE.test(key) || COMMENT_KEY_RE.test(key);
}

interface BucketPutLike {
  put: (key: string, body: ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => Promise<unknown>;
}

export function publicUrlForKey(key: string): string {
  try {
    const env = getEnv();
    if (env.R2_PUBLIC_URL) return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
    if (getWorkerBinding('COVERS')) return `/uploads/${key}`;
    if (env.R2_ENDPOINT) return `${env.R2_ENDPOINT.replace(/\/$/, '')}/${key}`;
  } catch {
    return `/uploads/${key}`;
  }
  return `/uploads/${key}`;
}

export async function presignPutObjectUrl(key: string, mimeType: string, expiresInSeconds = 900): Promise<string | null> {
  if (!COMMENT_KEY_RE.test(key)) return null;
  let env: ReturnType<typeof getEnv>;
  try {
    env = getEnv();
  } catch {
    return null;
  }
  if (!env.R2_ENDPOINT || !env.R2_BUCKET || !env.R2_ACCESS_KEY || !env.R2_SECRET_KEY) return null;
  try {
    const spec = '@aws-sdk/s3-request-presigner';
    const presigner = (await import(/* @vite-ignore */ spec)) as any;
    const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
    const client = new S3Client({ region: 'auto', endpoint: env.R2_ENDPOINT,
      credentials: { accessKeyId: env.R2_ACCESS_KEY, secretAccessKey: env.R2_SECRET_KEY } });
    return await presigner.getSignedUrl(client, new PutObjectCommand({ Bucket: env.R2_BUCKET, Key: key, ContentType: mimeType }), { expiresIn: expiresInSeconds });
  } catch {
    return null;
  }
}

export async function putObjectKey(key: string, body: ArrayBuffer | Uint8Array, mimeType: string): Promise<boolean> {
  if (!isOwnedKey(key)) return false;
  try {
    const bucket = getWorkerBinding<BucketPutLike>('COVERS');
    if (bucket) {
      await bucket.put(key, body, { httpMetadata: { contentType: mimeType } });
      return true;
    }
  } catch (err) {
    console.error('[upload] binding put failed', err);
  }
  try {
    const env = getEnv();
    if (env.R2_ENDPOINT && env.R2_BUCKET && env.R2_ACCESS_KEY && env.R2_SECRET_KEY) {
      try {
        const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
        const client = new S3Client({ region: 'auto', endpoint: env.R2_ENDPOINT,
          credentials: { accessKeyId: env.R2_ACCESS_KEY, secretAccessKey: env.R2_SECRET_KEY } });
        await client.send(new PutObjectCommand({ Bucket: env.R2_BUCKET, Key: key, Body: Buffer.from(body as Uint8Array), ContentType: mimeType }));
        return true;
      } catch (err) {
        console.error('[upload] R2 put failed', err);
      }
    }
  } catch {
    return false;
  }
  if (isWorkersRuntime()) return false;
  try {
    const { promises: fs } = await import('node:fs');
    const target = path.resolve(process.cwd(), 'uploads', key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(body as Uint8Array));
    return true;
  } catch (err) {
    console.error('[upload] local put failed', err);
    return false;
  }
}

export async function deleteObjectKey(key: string): Promise<void> {
  if (!isOwnedKey(key)) return;
  try {
    const bucket = getWorkerBinding<{ delete: (k: string) => Promise<unknown> }>('COVERS');
    if (bucket) await bucket.delete(key).catch((err) => console.error('[upload] binding delete failed', err));
  } catch (err) {
    console.error('[upload] binding delete failed', err);
  }
  try {
    const env = getEnv();
    if (env.R2_ENDPOINT && env.R2_BUCKET && env.R2_ACCESS_KEY && env.R2_SECRET_KEY) {
      try {
        const { S3Client, DeleteObjectCommand } = await import('@aws-sdk/client-s3');
        const client = new S3Client({ region: 'auto', endpoint: env.R2_ENDPOINT,
          credentials: { accessKeyId: env.R2_ACCESS_KEY, secretAccessKey: env.R2_SECRET_KEY } });
        await client.send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
      } catch (err) {
        console.error('[upload] R2 delete failed', err);
      }
    }
  } catch {
    return;
  }
  try {
    if (typeof process !== 'undefined' && process.cwd) {
      const { promises: fs } = await import('node:fs');
      await fs.unlink(path.resolve(process.cwd(), 'uploads', key)).catch(() => undefined);
    }
  } catch (err) {
    console.error('[upload] local delete failed', err);
  }
}

export function buildUploadFilename(folder: string, mime: string): string {
  const ext = MIME_EXT[mime];
  if (!ext) throw new Error('unsupported mime');
  return `${folder}/${crypto.randomUUID()}${ext}`;
}

export function parseUploadKey(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const value = url.trim();
  if (!value) return null;
  const rel = REL_URL_RE.exec(value);
  if (rel) return `${rel[1]}/${rel[2]}`;
  try {
    const env = getEnv();
    for (const base of [env.R2_PUBLIC_URL, env.R2_ENDPOINT]) {
      if (!base) continue;
      const prefix = base.replace(/\/$/, '') + '/';
      if (value.startsWith(prefix)) {
        const rest = value.slice(prefix.length);
        if (KEY_RE.test(rest)) return rest;
      }
    }
  } catch {
    // Env may be unavailable in pure unit tests; continue to absolute URL check.
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const m = REL_URL_RE.exec(parsed.pathname);
      if (m) {
        const host = parsed.hostname.toLowerCase();
        const isLocalOrWorkers = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.workers.dev');
        let matchesEnvOrigin = false;
        try {
          const env = getEnv();
          for (const base of [env.R2_PUBLIC_URL, env.R2_ENDPOINT]) {
            if (!base) continue;
            if (new URL(base).origin === parsed.origin) {
              matchesEnvOrigin = true;
              break;
            }
          }
        } catch {
          // Ignore missing env.
        }
        if (UUID_FILENAME_RE.test(m[2]) || isLocalOrWorkers || matchesEnvOrigin) {
          return `${m[1]}/${m[2]}`;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function deleteUploadKey(key: string): Promise<void> {
  await deleteObjectKey(key);
}
