import { z } from 'zod';

import { AppError } from '../api/errors';

/** Todo lo que llega de fuera (backend, WebView) se valida aquí: se trata como NO confiable. */

const mime = z.string().regex(/^(video|audio|image)\/[\w.+-]+$/i);

const lockedFormatSchema = z.object({
  id: z.string().min(1).max(64),
  mediaType: z.enum(['video', 'audio']),
  height: z.number().int().min(0).max(4320).nullable(),
  bitrate: z.number().int().min(1).max(512).nullish(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  ext: z.string().max(8).nullish(),
  quality: z.string().max(64),
});

export const formatSchema = z.object({
  id: z.string().min(1).max(64),
  mediaType: z.enum(['video', 'audio']).default('video'),
  height: z.number().int().min(0).max(4320).nullish(),
  bitrate: z.number().int().min(1).max(512).nullish(),
  sizeBytes: z.number().int().nonnegative().nullish(),
  mime,
  ext: z.string().max(8).nullish(),
  hasAudio: z.boolean(),
  url: z.string().min(1).max(4096),
  mode: z.enum(['direct', 'proxy']).default('direct'),
});

export const resolveResultSchema = z
  .object({
    id: z.string().min(1).max(128),
    platform: z.enum(['youtube', 'facebook', 'tiktok', 'instagram']),
    title: z.string().max(300),
    thumbnail: z.string().max(2048).nullish(),
    duration: z.number().nonnegative().nullish(),
    formats: z.array(formatSchema).max(30),
    lockedFormats: z.array(lockedFormatSchema).max(30).optional(),
  })
  .refine((result) => result.formats.length > 0 || (result.lockedFormats?.length ?? 0) > 0);

export const accountResponseSchema = z.object({
  userId: z.string().uuid(),
  deviceId: z.string().uuid(),
  role: z.enum(['FREE', 'PREMIUM', 'ADMIN']),
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  entitlements: z.object({
    platforms: z.array(z.string()),
    maxVideoHeight: z.number().int().positive().nullable(),
    maxAudioBitrate: z.number().int().positive().nullable(),
    whatsapp: z.boolean(),
  }),
});

const tiktokMediaDomains = [
  'tiktok.com',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokcdn-in.com',
  'byteoversea.com',
  'ibytedtos.com',
];

const tiktokDownloadUrlSchema = z
  .string()
  .url()
  .max(8192)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.port &&
        tiktokMediaDomains.some(
          (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`),
        )
      );
    } catch {
      return false;
    }
  });

function isTikTokAuthorizationUrl(value: string) {
  try {
    return new URL(value).origin === 'https://www.tiktok.com';
  } catch {
    return false;
  }
}

export const tiktokConnectionSchema = z.object({
  configured: z.boolean(),
  connected: z.boolean(),
  openId: z.string().optional(),
  scopes: z.string().optional(),
  expiresAt: z.string().datetime().optional(),
});

export const tiktokAuthorizationSchema = z.object({
  authorizationUrl: z.string().url().refine(isTikTokAuthorizationUrl),
});

export const tiktokExportStatusSchema = z.object({
  requestId: z
    .string()
    .regex(/^\d{1,32}$/)
    .nullable(),
  status: z.enum(['pending', 'downloading', 'expired', 'cancelled']).nullable(),
});

export const tiktokVideosSchema = z.object({
  videos: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        title: z.string().min(1).max(200),
        createdAt: z.string().nullable(),
        downloadUrl: tiktokDownloadUrlSchema,
        grant: z.string().min(1).max(4096),
      }),
    )
    .max(1000),
});

export function parseAccountResponse(data) {
  const parsed = accountResponseSchema.safeParse(data);
  if (!parsed.success) throw new AppError('INVALID_RESPONSE');
  return parsed.data;
}

export function parseResolveResult(data) {
  const parsed = resolveResultSchema.safeParse(data);
  if (!parsed.success) throw new AppError('INVALID_RESPONSE');
  return parsed.data;
}

export const snifferMessageSchema = z.object({
  v: z.literal(1),
  type: z.enum(['media', 'location']),
  url: z.string().max(4096).optional(),
  pageUrl: z.string().max(4096).optional(),
  mime: z.string().max(100).optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  duration: z.number().optional(),
  title: z.string().max(300).optional(),
  poster: z.string().max(2048).optional(),
  unsupported: z.boolean().optional(),
});

/** Devuelve el mensaje validado o null si no es válido (nunca lanza). */
export function parseSnifferMessage(raw) {
  try {
    const parsed = snifferMessageSchema.safeParse(typeof raw === 'string' ? JSON.parse(raw) : raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
