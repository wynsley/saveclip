import * as FileSystem from 'expo-file-system/legacy';
import * as Haptics from 'expo-haptics';

import { AppError, toAppError } from '@/core/api/errors';
import { beginDownloadActivity, finishDownloadActivityQuietly } from '@/core/api/downloadActivity';
import { withRetry } from '@/core/api/retry';
import { ALLOWED_MIME_PREFIXES, LIMITS } from '@/core/config/limits';
import { getMediaPermission } from '@/core/permissions';
import { devHttpHosts } from '@/core/resolvers/ApiResolver';
import { extensionFromMime } from '@/core/security/sanitizeFilename';
import { validateDownloadUrl } from '@/core/security/validateUrl';
import {
  deleteQuiet,
  ensureTmpDir,
  fileSize,
  freeSpace,
  saveDownloadedMedia,
  TMP_DIR,
} from '@/core/storage';
import { logger } from '@/core/logger';
import { useHistoryStore } from '@/features/history/store/history.store';

import { useQueueStore } from '../store/queue.store';
import type { QueueItem } from '../store/queue.store';
import { nextToStart } from './queuePolicy';

/**
 * Motor de descargas (singleton, sin UI). Responsabilidades:
 *  - cola FIFO con máximo de concurrentes (LIMITS.maxConcurrentDownloads)
 *  - descarga con progreso, velocidad y ETA reales (createDownloadResumable)
 *  - pausar / reanudar / cancelar, y reanudar tras cerrar la app (resumeData persistido)
 *  - reintentos con backoff ante fallos de red
 *  - guardado final en el álbum de la galería y registro en el historial
 *
 * Importante: las descargas viven mientras la app está abierta (FileSystem no hace descargas en
 * segundo plano en Android). Al cerrar la app quedan pausadas y se pueden reanudar.
 */

const queue = () => useQueueStore.getState();
const history = () => useHistoryStore.getState();

const handles = new Map(); // id -> DownloadResumable en curso
const intents = new Map(); // id -> 'pause' | 'cancel' | 'toolarge' (qué pidió el usuario/el motor)
const meters = new Map(); // id -> { t, bytes, speed, lastUi } para velocidad y ETA
const running = new Set();

const isMimeAllowed = (mime) =>
  ALLOWED_MIME_PREFIXES.some((p) => String(mime).toLowerCase().startsWith(p));

function errorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('message' in error)) return undefined;
  return String(error.message);
}

function errorCauseMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('cause' in error)) return undefined;
  return errorMessage(error.cause);
}

/* ------------------------------ API pública ------------------------------ */

/** Valida y agrega una descarga a la cola. Lanza AppError si no es válida. */
function enqueue({ pageUrl, info, format, albumName, tiktokGrant = null }) {
  validateDownloadUrl(format.url, { allowHttpHosts: devHttpHosts() });
  if (!isMimeAllowed(format.mime)) throw new AppError('UNSUPPORTED_STREAM');
  if (format.sizeBytes && format.sizeBytes > LIMITS.maxFileBytes)
    throw new AppError('FILE_TOO_LARGE');

  const id = `${String(info.id)
    .replace(/[^\w-]/g, '')
    .slice(
      0,
      30,
    )}-${format.mediaType ?? 'video'}-${format.height ?? format.bitrate ?? 'x'}-${Date.now().toString(36)}`;
  queue().add({
    id,
    pageUrl,
    platform: info.platform,
    mediaType: format.mediaType ?? 'video',
    title: info.title,
    thumbnail: info.thumbnail ?? null,
    duration: info.duration ?? null,
    quality: format.quality ?? null,
    height: format.height ?? null,
    bitrate: format.bitrate ?? null,
    sizeBytes: format.sizeBytes ?? null,
    mime: format.mime,
    ext: format.ext ?? extensionFromMime(format.mime),
    mode: format.mode ?? 'direct',
    sourceUrl: format.url,
    tiktokGrant,
    albumName,
    status: 'queued',
    progress: 0,
    speed: 0,
    eta: null,
    tmpPath: null,
    resumeData: null,
    createdAt: Date.now(),
  });
  pump();
  return id;
}

async function pause(id) {
  const item = find(id);
  if (!item) return;
  if (!running.has(id)) {
    queue().update(id, { status: 'paused', speed: 0, eta: null });
    return;
  }
  intents.set(id, 'pause');
  const handle = handles.get(id);
  try {
    const state = await handle?.pauseAsync();
    queue().update(id, { resumeData: state?.resumeData ?? handle?.savable?.().resumeData ?? null });
  } catch (error) {
    logger.warn('pause failed', errorMessage(error));
  }
}

function resume(id) {
  const item = find(id);
  if (!item || item.status !== 'paused') return;
  queue().update(id, { status: 'queued', error: null });
  pump();
}

async function cancel(id) {
  const item = find(id);
  if (!item) return;
  if (!running.has(id)) {
    await deleteQuiet(item.tmpPath);
    queue().remove(id);
    return;
  }
  intents.set(id, 'cancel');
  try {
    await handles.get(id)?.cancelAsync();
  } catch (error) {
    logger.warn('cancel failed', errorMessage(error));
  }
}

/** Llamar una vez al iniciar la app: arranca lo que haya quedado en cola. */
function init() {
  pump();
}

/* ------------------------------- Internos -------------------------------- */

const find = (id: string): QueueItem | undefined => queue().items.find((i) => i.id === id);

function pump() {
  const max = LIMITS.maxConcurrentDownloads;
  for (const item of nextToStart(queue().items, running, max)) {
    running.add(item.id);
    run(item.id)
      .catch((error) => logger.error('engine crashed', error?.message))
      .finally(() => {
        running.delete(item.id);
        handles.delete(item.id);
        meters.delete(item.id);
        intents.delete(item.id);
        pump();
      });
  }
}

async function preflight(item) {
  validateDownloadUrl(item.sourceUrl, { allowHttpHosts: devHttpHosts() });
  if ((await getMediaPermission()) !== 'granted') throw new AppError('PERMISSION_DENIED');
  if (item.sizeBytes) {
    const free = await freeSpace();
    if (free < item.sizeBytes * LIMITS.freeSpaceMargin) throw new AppError('NO_SPACE');
  }
}

function checkResponse(result, mediaType: 'video' | 'audio') {
  const status = result?.status ?? 0;
  const mime = result?.mimeType ?? '';
  if (__DEV__) console.warn('[download] respuesta HTTP:', status, mime);
  if (status === 429) throw new AppError('RATE_LIMITED');
  if (status >= 500) throw new AppError('RESOLVER_DOWN');
  if (status >= 400) throw new AppError('NOT_AVAILABLE'); // 403/404: enlace vencido o retirado
  // Un enlace vencido suele devolver una página HTML en vez del video.
  const expectedPrefix = `${mediaType}/`;
  if (
    mime &&
    ((!isMimeAllowed(mime) && !/octet-stream/i.test(mime)) ||
      (!String(mime).toLowerCase().startsWith(expectedPrefix) && !/octet-stream/i.test(mime)))
  )
    throw new AppError('NOT_AVAILABLE');
}

function makeProgressCallback(id) {
  return ({ totalBytesWritten, totalBytesExpectedToWrite }) => {
    const item = find(id);
    if (!item) return;
    const now = Date.now();
    const m = meters.get(id) ?? { t: now, bytes: totalBytesWritten, speed: 0, lastUi: 0 };

    const dt = (now - m.t) / 1000;
    if (dt >= 0.5) {
      const instant = (totalBytesWritten - m.bytes) / dt;
      m.speed = m.speed ? m.speed * 0.7 + instant * 0.3 : instant; // suavizado
      m.t = now;
      m.bytes = totalBytesWritten;
    }

    // Si el servidor no envía Content-Length (proxy con ffmpeg) se usa el tamaño estimado.
    const total = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : (item.sizeBytes ?? 0);
    const progress = total > 0 ? Math.min(0.99, totalBytesWritten / total) : 0;
    const eta =
      m.speed > 0 && total > totalBytesWritten ? (total - totalBytesWritten) / m.speed : null;

    if (now - m.lastUi >= 250) {
      m.lastUi = now;
      queue().update(id, { progress, speed: m.speed, eta });
    }
    meters.set(id, m);

    if (totalBytesWritten > LIMITS.maxFileBytes && !intents.has(id)) {
      intents.set(id, 'toolarge');
      handles
        .get(id)
        ?.cancelAsync()
        .catch(() => {});
    }
  };
}

/** Descarga con reintentos. Devuelve la ruta local o null si el usuario pausó/canceló. */
async function download(item) {
  await ensureTmpDir();
  const path = item.tmpPath ?? `${TMP_DIR}${item.id}.${item.ext ?? extensionFromMime(item.mime)}`;
  queue().update(item.id, { tmpPath: path });

  let resumeData = item.mode === 'direct' ? (item.resumeData ?? undefined) : undefined;

  await withRetry(
    async () => {
      const handle = FileSystem.createDownloadResumable(
        item.sourceUrl,
        path,
        {},
        makeProgressCallback(item.id),
        resumeData,
      );
      handles.set(item.id, handle);
      let result;
      try {
        result = await handle.downloadAsync();
      } catch (error) {
        if (intents.has(item.id)) return; // la interrupción fue intencional (pausa/cancelar)
        // Antes de reintentar se conserva el punto de reanudación, si el modo lo permite.
        if (item.mode === 'direct') resumeData = handle.savable?.().resumeData ?? undefined;
        throw toAppError(error);
      }
      if (intents.has(item.id)) return;
      checkResponse(result, item.mediaType ?? 'video');
    },
    { retries: LIMITS.downloadRetries, baseMs: LIMITS.retryBaseMs },
  );

  return intents.has(item.id) ? null : path;
}

async function completeDownload(item, path, size) {
  queue().update(item.id, { status: 'saving', progress: 1, speed: 0, eta: null });
  const saved = await saveDownloadedMedia(path, item.albumName, {
    id: item.id,
    title: item.title,
    mime: item.mime,
    mediaType: item.mediaType ?? 'video',
  });
  await deleteQuiet(path);

  history().add({
    id: item.id,
    pageUrl: item.pageUrl,
    platform: item.platform,
    mediaType: item.mediaType ?? 'video',
    title: item.title,
    thumbnail: item.thumbnail,
    duration: item.duration,
    quality: item.quality,
    status: 'completed',
    error: null,
    sizeBytes: size,
    createdAt: Date.now(),
    assetId: saved.assetId,
    filePath: saved.uri,
  });
  queue().remove(item.id);
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
}

async function recordFailedDownload(id, item, error) {
  const err = toAppError(error);
  const latest = find(id);
  await deleteQuiet(latest?.tmpPath);
  history().add({
    id,
    pageUrl: item.pageUrl,
    platform: item.platform,
    mediaType: item.mediaType ?? 'video',
    title: item.title,
    thumbnail: item.thumbnail,
    duration: item.duration,
    quality: item.quality,
    status: 'failed',
    error: err.code,
    sizeBytes: item.sizeBytes,
    createdAt: Date.now(),
    assetId: null,
    filePath: null,
  });
  queue().remove(id);
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
  logger.warn('download failed', err.code); // solo el código: nunca URLs ni títulos
  if (__DEV__)
    console.warn('[download] causa real:', err.code, errorMessage(error), errorCauseMessage(error)); // solo el código: nunca URLs ni títulos
}

async function run(id) {
  let item = find(id);
  if (!item) return;
  queue().update(id, { status: 'downloading', error: null });
  item = find(id);
  if (!item) return;

  let activityId = null;
  try {
    activityId = await beginDownloadActivity({
      platform: item.platform,
      mediaType: item.mediaType,
      height: item.height,
      bitrate: item.bitrate,
      sizeBytes: item.sizeBytes,
      ...(item.platform === 'tiktok'
        ? { sourceUrl: item.sourceUrl, tiktokGrant: item.tiktokGrant }
        : {}),
    });
    await preflight(item);
    const path = await download(item);

    const intent = intents.get(id);
    if (intent === 'pause') {
      queue().update(id, { status: 'paused', speed: 0, eta: null });
      await finishDownloadActivityQuietly(activityId, {
        status: 'FAILED',
        errorCode: 'CANCELLED',
      });
      return;
    }
    if (intent === 'cancel') {
      await deleteQuiet(item.tmpPath);
      queue().remove(id);
      await finishDownloadActivityQuietly(activityId, {
        status: 'FAILED',
        errorCode: 'CANCELLED',
      });
      return;
    }
    if (intent === 'toolarge') throw new AppError('FILE_TOO_LARGE');
    if (!path) return;

    const size = await fileSize(path);
    if (size === 0) throw new AppError('NOT_AVAILABLE');
    if (size > LIMITS.maxFileBytes) throw new AppError('FILE_TOO_LARGE');

    await completeDownload(item, path, size);
    await finishDownloadActivityQuietly(activityId, { status: 'COMPLETED', sizeBytes: size });
  } catch (error) {
    await recordFailedDownload(id, item, error);
    await finishDownloadActivityQuietly(activityId, {
      status: 'FAILED',
      errorCode: toAppError(error).code,
    });
  }
}

export const downloadEngine = { enqueue, pause, resume, cancel, init };
