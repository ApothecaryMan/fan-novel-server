export const IMAGE_MIME_TYPES = ['image/webp', 'image/jpeg', 'image/png', 'image/gif'] as const;
export const AUDIO_MIME_TYPES = ['audio/mp4', 'audio/aac', 'audio/ogg', 'audio/webm'] as const;

export const STATIC_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const GIF_MAX_BYTES = 3 * 1024 * 1024;
export const AUDIO_MAX_BYTES = 1 * 1024 * 1024;
export const AUDIO_MIN_DURATION_MS = 400;
export const AUDIO_MAX_DURATION_MS = 60_000;
export const MAX_IMAGES_PER_COMMENT = 4;
export const MAX_AUDIO_PER_COMMENT = 1;
export const DAILY_ATTACHMENT_QUOTA_FREE = 10;
export const DAILY_ATTACHMENT_QUOTA_PRO = 100;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mp4': '.mp4',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm',
};

export type AttachmentKind = 'image' | 'audio';

export interface AttachmentLike {
  id: string;
  kind: string;
  mimeType: string;
  publicUrl: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

export interface ApiAttachment {
  id: string;
  kind: string;
  url: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

export function toApiAttachment(row: AttachmentLike): ApiAttachment {
  return {
    id: row.id,
    kind: row.kind,
    url: row.publicUrl,
    mimeType: row.mimeType,
    width: row.width ?? null,
    height: row.height ?? null,
    durationMs: row.durationMs ?? null,
  };
}

export function attachmentExtension(mimeType: string): string | null {
  return MIME_EXT[mimeType] ?? null;
}

export function buildCommentAttachmentKey(userId: string, attachmentId: string, mimeType: string): string {
  const ext = attachmentExtension(mimeType);
  if (!ext) throw new Error('unsupported mime');
  return `comments/${userId}/${attachmentId}${ext}`;
}

export function maxBytesFor(kind: AttachmentKind, mimeType: string): number {
  if (kind === 'audio') return AUDIO_MAX_BYTES;
  return mimeType === 'image/gif' ? GIF_MAX_BYTES : STATIC_IMAGE_MAX_BYTES;
}

export function dailyAttachmentQuota(plan: string | null | undefined): number {
  return plan === 'pro' ? DAILY_ATTACHMENT_QUOTA_PRO : DAILY_ATTACHMENT_QUOTA_FREE;
}

export function utcDayStart(nowMs: number): Date {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export interface PresignInput {
  kind: string;
  mimeType: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
}

export type PresignValidation =
  | { ok: true; value: Required<Pick<PresignInput, 'kind' | 'mimeType' | 'sizeBytes'>> & PresignInput }
  | { ok: false; code: string; error: string; status: number };

function fail(code: string, error: string, status = 400): PresignValidation {
  return { ok: false, code, error, status };
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

export function validatePresignInput(input: PresignInput): PresignValidation {
  const { kind, mimeType, sizeBytes, width, height, durationMs } = input;
  if (kind !== 'image' && kind !== 'audio') return fail('unsupported_kind', 'نوع المرفق غير مدعوم');
  const allowed = kind === 'image' ? IMAGE_MIME_TYPES : AUDIO_MIME_TYPES;
  if (!(allowed as readonly string[]).includes(mimeType)) {
    return fail('unsupported_mime', kind === 'image' ? 'نوع الصورة غير مدعوم' : 'نوع الصوت غير مدعوم');
  }
  if (!isPositiveInt(sizeBytes)) return fail('invalid_size', 'حجم الملف غير صالح');
  if (sizeBytes > maxBytesFor(kind, mimeType)) return fail('file_too_large', 'حجم الملف يتجاوز الحد المسموح', 413);
  if (width != null && (!isPositiveInt(width) || width > 10000)) return fail('invalid_dimensions', 'أبعاد الصورة غير صالحة');
  if (height != null && (!isPositiveInt(height) || height > 10000)) return fail('invalid_dimensions', 'أبعاد الصورة غير صالحة');
  if (kind === 'audio') {
    if (width != null || height != null) return fail('invalid_dimensions', 'أبعاد الصورة غير صالحة للتسجيلات الصوتية');
    if (!isPositiveInt(durationMs) || durationMs < AUDIO_MIN_DURATION_MS || durationMs > AUDIO_MAX_DURATION_MS) {
      return fail('invalid_duration', 'مدة التسجيل يجب أن تكون بين 0.4 و60 ثانية');
    }
  } else if (durationMs != null) {
    return fail('invalid_duration', 'مدة التسجيل غير صالحة للصور');
  }
  return { ok: true, value: input };
}

export type AttachmentComboValidation =
  | { ok: true }
  | { ok: false; code: string; error: string; status: number };

export function validateAttachmentCombo(kinds: string[]): AttachmentComboValidation {
  const images = kinds.filter((k) => k === 'image').length;
  const audios = kinds.filter((k) => k === 'audio').length;
  if (images > 0 && audios > 0) {
    return { ok: false, code: 'mixed_attachments', error: 'لا يمكن خلط الصور مع التسجيلات الصوتية في تعليق واحد', status: 400 };
  }
  if (audios > MAX_AUDIO_PER_COMMENT) {
    return { ok: false, code: 'too_many_attachments', error: 'تعليق واحد يسمح بتسجيل صوتي واحد فقط', status: 400 };
  }
  if (images > MAX_IMAGES_PER_COMMENT) {
    return { ok: false, code: 'too_many_attachments', error: `تعليق واحد يسمح بحد أقصى ${MAX_IMAGES_PER_COMMENT} صور`, status: 400 };
  }
  return { ok: true };
}
