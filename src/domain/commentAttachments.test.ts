import { describe, expect, it } from 'vitest';
import {
  AUDIO_MAX_DURATION_MS, AUDIO_MIN_DURATION_MS, DAILY_ATTACHMENT_QUOTA_FREE, DAILY_ATTACHMENT_QUOTA_PRO,
  GIF_MAX_BYTES, STATIC_IMAGE_MAX_BYTES, buildCommentAttachmentKey, dailyAttachmentQuota,
  toApiAttachment, validateAttachmentCombo, validatePresignInput,
} from './commentAttachments.js';

const MB = 1024 * 1024;

describe('validatePresignInput', () => {
  it('accepts static images up to 2MB and GIFs up to 3MB', () => {
    expect(validatePresignInput({ kind: 'image', mimeType: 'image/png', sizeBytes: STATIC_IMAGE_MAX_BYTES }).ok).toBe(true);
    expect(validatePresignInput({ kind: 'image', mimeType: 'image/webp', sizeBytes: 10 }).ok).toBe(true);
    expect(validatePresignInput({ kind: 'image', mimeType: 'image/gif', sizeBytes: GIF_MAX_BYTES }).ok).toBe(true);
  });

  it('rejects oversized images with 413', () => {
    const png = validatePresignInput({ kind: 'image', mimeType: 'image/png', sizeBytes: STATIC_IMAGE_MAX_BYTES + 1 });
    expect(png).toMatchObject({ ok: false, code: 'file_too_large', status: 413 });
    const gif = validatePresignInput({ kind: 'image', mimeType: 'image/gif', sizeBytes: GIF_MAX_BYTES + 1 });
    expect(gif).toMatchObject({ ok: false, code: 'file_too_large', status: 413 });
  });

  it('rejects unsupported mimes and kind/mime mismatches', () => {
    expect(validatePresignInput({ kind: 'image', mimeType: 'image/svg+xml', sizeBytes: 10 })).toMatchObject({ ok: false, code: 'unsupported_mime' });
    expect(validatePresignInput({ kind: 'image', mimeType: 'audio/mp4', sizeBytes: 10 })).toMatchObject({ ok: false, code: 'unsupported_mime' });
    expect(validatePresignInput({ kind: 'audio', mimeType: 'image/png', sizeBytes: 10, durationMs: 1000 })).toMatchObject({ ok: false, code: 'unsupported_mime' });
    expect(validatePresignInput({ kind: 'video', mimeType: 'video/mp4', sizeBytes: 10 })).toMatchObject({ ok: false, code: 'unsupported_kind' });
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/mpeg', sizeBytes: 10, durationMs: 1000 })).toMatchObject({ ok: false, code: 'unsupported_mime' });
  });

  it('enforces the 0.4s-60s voice-note duration bounds', () => {
    expect(AUDIO_MIN_DURATION_MS).toBe(400);
    expect(AUDIO_MAX_DURATION_MS).toBe(60_000);
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 399 })).toMatchObject({ ok: false, code: 'invalid_duration' });
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 1000, durationMs: 400 }).ok).toBe(true);
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/ogg', sizeBytes: 1000, durationMs: 60_000 }).ok).toBe(true);
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/webm', sizeBytes: 1000, durationMs: 60_001 })).toMatchObject({ ok: false, code: 'invalid_duration' });
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/aac', sizeBytes: 1000 })).toMatchObject({ ok: false, code: 'invalid_duration' });
  });

  it('enforces the 1MB audio cap and rejects image dimensions on audio', () => {
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: MB, durationMs: 1000 }).ok).toBe(true);
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: MB + 1, durationMs: 1000 })).toMatchObject({ ok: false, status: 413 });
    expect(validatePresignInput({ kind: 'audio', mimeType: 'audio/mp4', sizeBytes: 100, durationMs: 1000, width: 10 })).toMatchObject({ ok: false, code: 'invalid_dimensions' });
    expect(validatePresignInput({ kind: 'image', mimeType: 'image/png', sizeBytes: 100, durationMs: 1000 })).toMatchObject({ ok: false, code: 'invalid_duration' });
  });

  it('rejects non-positive sizes', () => {
    expect(validatePresignInput({ kind: 'image', mimeType: 'image/png', sizeBytes: 0 })).toMatchObject({ ok: false, code: 'invalid_size' });
  });
});

describe('dailyAttachmentQuota', () => {
  it('is 10 free / 100 pro and fails closed to free', () => {
    expect(DAILY_ATTACHMENT_QUOTA_FREE).toBe(10);
    expect(DAILY_ATTACHMENT_QUOTA_PRO).toBe(100);
    expect(dailyAttachmentQuota('free')).toBe(10);
    expect(dailyAttachmentQuota('pro')).toBe(100);
    expect(dailyAttachmentQuota(null)).toBe(10);
    expect(dailyAttachmentQuota('bogus')).toBe(10);
  });
});

describe('validateAttachmentCombo', () => {
  it('allows up to 4 images or a single audio, never mixed', () => {
    expect(validateAttachmentCombo([]).ok).toBe(true);
    expect(validateAttachmentCombo(['image', 'image', 'image', 'image']).ok).toBe(true);
    expect(validateAttachmentCombo(['image', 'image', 'image', 'image', 'image'])).toMatchObject({ ok: false, code: 'too_many_attachments' });
    expect(validateAttachmentCombo(['audio']).ok).toBe(true);
    expect(validateAttachmentCombo(['audio', 'audio'])).toMatchObject({ ok: false, code: 'too_many_attachments' });
    expect(validateAttachmentCombo(['image', 'audio'])).toMatchObject({ ok: false, code: 'mixed_attachments' });
  });
});

describe('keys and wire shape', () => {
  it('builds comments/{userId}/{attachmentId}.{ext} keys', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    expect(buildCommentAttachmentKey('user-1', id, 'image/gif')).toBe(`comments/user-1/${id}.gif`);
    expect(buildCommentAttachmentKey('user-1', id, 'audio/webm')).toBe(`comments/user-1/${id}.webm`);
    expect(buildCommentAttachmentKey('user-1', id, 'image/jpeg')).toBe(`comments/user-1/${id}.jpg`);
  });

  it('projects rows onto the additive wire shape with nulls preserved', () => {
    expect(toApiAttachment({ id: 'a1', kind: 'image', mimeType: 'image/png', publicUrl: '/uploads/comments/u/a1.png', width: 800, height: 600, durationMs: null }))
      .toEqual({ id: 'a1', kind: 'image', url: '/uploads/comments/u/a1.png', mimeType: 'image/png', width: 800, height: 600, durationMs: null });
    expect(toApiAttachment({ id: 'a2', kind: 'audio', mimeType: 'audio/ogg', publicUrl: '/uploads/comments/u/a2.ogg', width: null, height: null, durationMs: 5000 }))
      .toEqual({ id: 'a2', kind: 'audio', url: '/uploads/comments/u/a2.ogg', mimeType: 'audio/ogg', width: null, height: null, durationMs: 5000 });
  });
});
