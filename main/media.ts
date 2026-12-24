// =============================================================================
// main/media.ts — Persistent thumbnail cache & LOD pipeline
// =============================================================================
// Extracts Krita (.kra) previews/merged images lazily, resizes image LOD tiers
// with Electron's nativeImage, deduplicates concurrent requests, and persists
// generated assets to userData/thumb-cache with atomic writes.

import crypto from "crypto";
import fs, { Dirent, Stats } from "fs";
import path from "path";
import type { NativeImage } from "electron";
import type { ExtractKraOptions, KraEntryName, KraImageResult } from "./kra";
import type { AppIconResult, ExtractAppIconOptions, StatusError } from "./appIcon";

export type LodTier = "256" | "512" | "1024" | "full";
export type ResizableLod = Exclude<LodTier, "full">;

export interface MediaResponse {
  buffer: Buffer;
  mime: string;
}

export interface NativeImageFactory {
  createFromBuffer(buffer: Buffer): NativeImage;
}

export interface MediaServiceOptions {
  cacheDir: string;
  nativeImage: NativeImageFactory;
  extractKraImage: (kraPath: string, options?: ExtractKraOptions) => Promise<KraImageResult>;
  extractAppIcon?: ((appPath: string, options?: ExtractAppIconOptions) => Promise<AppIconResult>) | null;
  isAppBundlePath?: (filePath: string) => boolean;
  imageExtensions: readonly string[];
  maxCacheBytes?: number;
}

export interface PruneCacheOptions {
  maxBytes?: number;
}

export interface PruneCacheResult {
  deleted: number;
  remainingBytes: number;
}

export interface MediaService {
  getImageResponse(filePath: string, requestedLod?: string): Promise<MediaResponse>;
  pruneCache(options?: PruneCacheOptions): Promise<PruneCacheResult>;
  isAllowedImagePath(filePath: unknown): filePath is string;
  isAllowedAppPath(filePath: unknown): filePath is string;
  isAllowedMediaPath(filePath: unknown): filePath is string;
  isAllowedLod(lod: unknown): lod is LodTier;
  computeCacheKey(filePath: string, stat: Stats, lod: LodTier, sourceTag: string): string;
  readDiskCache(cacheKey: string): Promise<MediaResponse | null>;
  cacheDir: string;
}

interface GenerateImageParams {
  filePath: string;
  ext: string;
  lod: LodTier;
  cacheKey: string;
  preferPreview: boolean;
}

interface GenerateAppIconParams {
  appPath: string;
  lod: LodTier;
  cacheKey: string;
}

interface CacheCandidate {
  ext: ".png" | ".jpg";
  mime: "image/png" | "image/jpeg";
}

interface PruneFileEntry {
  fullPath: string;
  size: number;
  mtimeMs: number;
}

export const ALLOWED_LODS: ReadonlySet<string> = new Set<LodTier>(["256", "512", "1024", "full"]);
export const TIER_MAX_PX: Record<ResizableLod, number> = {
  "256": 256,
  "512": 512,
  "1024": 1024,
};
export const PASSTHROUGH_EXT: ReadonlySet<string> = new Set([".svg", ".gif"]);
export const DEFAULT_MAX_CACHE_BYTES = 250 * 1024 * 1024; // 250 MB
const STALE_TMP_MS = 60 * 60 * 1000; // 1 hour
const MAX_CONCURRENT_JOBS = 2;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".kra": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

const CACHE_CANDIDATES: readonly CacheCandidate[] = [
  { ext: ".png", mime: "image/png" },
  { ext: ".jpg", mime: "image/jpeg" },
];

export function getMimeForExt(ext: string): string {
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createStatusError(message: string, status: number): StatusError {
  const err = new Error(message) as StatusError;
  err.status = status;
  return err;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createMediaService({
  cacheDir,
  nativeImage,
  extractKraImage,
  extractAppIcon = null,
  isAppBundlePath = () => false,
  imageExtensions,
  maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
}: MediaServiceOptions): MediaService {
  const allowedExts = new Set(imageExtensions.map((ext) => ext.toLowerCase()));
  const inFlight = new Map<string, Promise<MediaResponse>>();
  const jobQueue: Array<() => void> = [];
  let activeJobs = 0;

  function isAllowedImagePath(filePath: unknown): filePath is string {
    if (typeof filePath !== "string" || !filePath) return false;
    return allowedExts.has(path.extname(filePath).toLowerCase());
  }

  function isAllowedAppPath(filePath: unknown): filePath is string {
    return Boolean(extractAppIcon) && typeof filePath === "string" && isAppBundlePath(filePath);
  }

  function isAllowedMediaPath(filePath: unknown): filePath is string {
    return isAllowedImagePath(filePath) || isAllowedAppPath(filePath);
  }

  function isAllowedLod(lod: unknown): lod is LodTier {
    return typeof lod === "string" && ALLOWED_LODS.has(lod);
  }

  function computeCacheKey(filePath: string, stat: Stats, lod: LodTier, sourceTag: string): string {
    return crypto
      .createHash("sha256")
      .update(`${filePath}|${stat.mtimeMs}|${stat.size}|${lod}|${sourceTag}`)
      .digest("hex");
  }

  function runWithConcurrency<T>(task: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const start = (): void => {
        activeJobs++;
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            activeJobs--;
            const next = jobQueue.shift();
            if (next) next();
          });
      };

      if (activeJobs < MAX_CONCURRENT_JOBS) {
        start();
      } else {
        jobQueue.push(start);
      }
    });
  }

  async function readDiskCache(cacheKey: string): Promise<MediaResponse | null> {
    for (const candidate of CACHE_CANDIDATES) {
      const candidatePath = path.join(cacheDir, `${cacheKey}${candidate.ext}`);
      try {
        const buffer = await fs.promises.readFile(candidatePath);
        // Best-effort touch so frequently viewed thumbnails stay newer during pruning.
        const now = new Date();
        fs.promises.utimes(candidatePath, now, now).catch(() => {});
        return { buffer, mime: candidate.mime };
      } catch {
        // Cache miss for this extension.
      }
    }
    return null;
  }

  async function writeDiskCache(cacheKey: string, buffer: Buffer, cacheExt: ".png" | ".jpg"): Promise<void> {
    await fs.promises.mkdir(cacheDir, { recursive: true });
    const targetPath = path.join(cacheDir, `${cacheKey}${cacheExt}`);
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.promises.writeFile(tmpPath, buffer);
      await fs.promises.rename(tmpPath, targetPath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async function generateAndCache({
    filePath,
    ext,
    lod,
    cacheKey,
    preferPreview,
  }: GenerateImageParams): Promise<MediaResponse> {
    const isKra = ext === ".kra";
    let sourceBuffer: Buffer;
    let sourceMime: string;
    let entryName: KraEntryName | null = null;

    if (isKra) {
      const extracted = await extractKraImage(filePath, { preferPreview });
      sourceBuffer = extracted.buffer;
      sourceMime = extracted.mime;
      entryName = extracted.entryName;
    } else {
      sourceBuffer = await fs.promises.readFile(filePath);
      sourceMime = getMimeForExt(ext);
    }

    // Krita full tier: persist the extracted mergedimage.png so we don't re-parse the ZIP.
    if (lod === "full") {
      if (isKra) {
        await writeDiskCache(cacheKey, sourceBuffer, ".png").catch((err: unknown) => {
          console.warn("thumb-cache write failed:", getErrorMessage(err));
        });
      }
      return { buffer: sourceBuffer, mime: sourceMime };
    }

    const tierPx = TIER_MAX_PX[lod];
    const isJpegSource = ext === ".jpg" || ext === ".jpeg";

    // Fast path for Krita's embedded preview.png on the 256px tier.
    if (isKra && lod === "256" && entryName === "preview.png") {
      await yieldToEventLoop();
      const previewImg = nativeImage.createFromBuffer(sourceBuffer);
      if (previewImg.isEmpty()) {
        await writeDiskCache(cacheKey, sourceBuffer, ".png").catch(() => {});
        return { buffer: sourceBuffer, mime: "image/png" };
      }
      const { width, height } = previewImg.getSize();
      if (Math.max(width, height) <= tierPx) {
        await writeDiskCache(cacheKey, sourceBuffer, ".png").catch(() => {});
        return { buffer: sourceBuffer, mime: "image/png" };
      }
      const scale = tierPx / Math.max(width, height);
      const resized = previewImg.resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        quality: "good",
      });
      await yieldToEventLoop();
      const output = resized.toPNG();
      await writeDiskCache(cacheKey, output, ".png").catch(() => {});
      return { buffer: output, mime: "image/png" };
    }

    await yieldToEventLoop();
    const img = nativeImage.createFromBuffer(sourceBuffer);
    if (img.isEmpty()) {
      // Let Chromium decode formats/bit-depths nativeImage cannot handle.
      return { buffer: sourceBuffer, mime: sourceMime };
    }

    const { width, height } = img.getSize();
    const maxSide = Math.max(width, height);
    if (maxSide <= tierPx) {
      // Do not upscale. Cache .kra extractions and pass through standard images as-is.
      const cacheExt: ".jpg" | ".png" = isJpegSource ? ".jpg" : ".png";
      if (isKra || sourceMime === "image/png" || isJpegSource) {
        await writeDiskCache(cacheKey, sourceBuffer, cacheExt).catch(() => {});
      }
      return { buffer: sourceBuffer, mime: sourceMime };
    }

    const scale = tierPx / maxSide;
    const resized = img.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: "good",
    });
    await yieldToEventLoop();

    const useJpeg = isJpegSource;
    const output = useJpeg ? resized.toJPEG(88) : resized.toPNG();
    const cacheExt: ".jpg" | ".png" = useJpeg ? ".jpg" : ".png";
    const mime = useJpeg ? "image/jpeg" : "image/png";

    await writeDiskCache(cacheKey, output, cacheExt).catch((err: unknown) => {
      console.warn("thumb-cache write failed:", getErrorMessage(err));
    });
    return { buffer: output, mime };
  }

  async function generateAndCacheAppIcon({
    appPath,
    lod,
    cacheKey,
  }: GenerateAppIconParams): Promise<MediaResponse> {
    if (!extractAppIcon) {
      throw createStatusError("App icon extraction is not configured", 500);
    }

    const tierPx = lod === "full" ? 1024 : TIER_MAX_PX[lod];
    const { buffer: sourceBuffer, mime: sourceMime } = await extractAppIcon(appPath, {
      targetSize: tierPx,
    });
    const useJpeg = sourceMime === "image/jpeg";
    const sourceCacheExt: ".jpg" | ".png" = useJpeg ? ".jpg" : ".png";

    if (lod === "full") {
      if (sourceMime === "image/png" || useJpeg) {
        await writeDiskCache(cacheKey, sourceBuffer, sourceCacheExt).catch((err: unknown) => {
          console.warn("thumb-cache write failed:", getErrorMessage(err));
        });
      }
      return { buffer: sourceBuffer, mime: sourceMime };
    }

    await yieldToEventLoop();
    const img = nativeImage.createFromBuffer(sourceBuffer);
    if (img.isEmpty()) {
      return { buffer: sourceBuffer, mime: sourceMime };
    }

    const { width, height } = img.getSize();
    const maxSide = Math.max(width, height);
    if (maxSide <= tierPx) {
      if (sourceMime === "image/png" || useJpeg) {
        await writeDiskCache(cacheKey, sourceBuffer, sourceCacheExt).catch((err: unknown) => {
          console.warn("thumb-cache write failed:", getErrorMessage(err));
        });
      }
      return { buffer: sourceBuffer, mime: sourceMime };
    }

    const scale = tierPx / maxSide;
    const resized = img.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: "good",
    });
    await yieldToEventLoop();

    const output = useJpeg ? resized.toJPEG(88) : resized.toPNG();
    await writeDiskCache(cacheKey, output, sourceCacheExt).catch((err: unknown) => {
      console.warn("thumb-cache write failed:", getErrorMessage(err));
    });
    return { buffer: output, mime: useJpeg ? "image/jpeg" : "image/png" };
  }

  async function getImageResponse(filePath: string, requestedLod: string = "512"): Promise<MediaResponse> {
    const isApp = isAllowedAppPath(filePath);
    if (!isApp && !isAllowedImagePath(filePath)) {
      throw createStatusError("Unsupported image file extension", 403);
    }
    if (!isAllowedLod(requestedLod)) {
      throw createStatusError("Invalid LOD tier", 400);
    }

    const stat = await fs.promises.stat(filePath);
    if (isApp) {
      if (!stat.isDirectory()) {
        throw createStatusError("Target app bundle is not a directory", 404);
      }

      let versionStat = stat;
      try {
        versionStat = await fs.promises.stat(path.join(filePath, "Contents", "Info.plist"));
      } catch {
        // Fall back to the bundle directory stat if Info.plist is missing.
      }

      const cacheKey = computeCacheKey(filePath, versionStat, requestedLod, "a");
      const cached = await readDiskCache(cacheKey);
      if (cached) {
        return cached;
      }

      const existing = inFlight.get(cacheKey);
      if (existing) {
        return existing;
      }

      const promise = runWithConcurrency(() =>
        generateAndCacheAppIcon({ appPath: filePath, lod: requestedLod, cacheKey }),
      ).finally(() => {
        inFlight.delete(cacheKey);
      });

      inFlight.set(cacheKey, promise);
      return promise;
    }

    if (!stat.isFile()) {
      throw createStatusError("Target path is not a regular file", 404);
    }

    const ext = path.extname(filePath).toLowerCase();
    const isKra = ext === ".kra";
    const lod: LodTier = PASSTHROUGH_EXT.has(ext) ? "full" : requestedLod;

    // Passthrough vectors/animated GIFs and standard full originals read straight from disk.
    if (!isKra && lod === "full") {
      const buffer = await fs.promises.readFile(filePath);
      return { buffer, mime: getMimeForExt(ext) };
    }

    const preferPreview = isKra && lod === "256";
    const cacheKey = computeCacheKey(filePath, stat, lod, preferPreview ? "p" : "m");

    const cached = await readDiskCache(cacheKey);
    if (cached) {
      return cached;
    }

    const existing = inFlight.get(cacheKey);
    if (existing) {
      return existing;
    }

    const promise = runWithConcurrency(() =>
      generateAndCache({ filePath, ext, lod, cacheKey, preferPreview }),
    ).finally(() => {
      inFlight.delete(cacheKey);
    });

    inFlight.set(cacheKey, promise);
    return promise;
  }

  async function pruneCache(options: PruneCacheOptions = {}): Promise<PruneCacheResult> {
    const limit = options.maxBytes ?? maxCacheBytes;
    let entries: Dirent[];
    try {
      entries = await fs.promises.readdir(cacheDir, { withFileTypes: true });
    } catch {
      return { deleted: 0, remainingBytes: 0 };
    }

    const now = Date.now();
    const files: PruneFileEntry[] = [];
    let totalBytes = 0;
    let deleted = 0;

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(cacheDir, entry.name);
      let stat: Stats;
      try {
        stat = await fs.promises.stat(fullPath);
      } catch {
        continue;
      }

      if (entry.name.endsWith(".tmp")) {
        if (now - stat.mtimeMs > STALE_TMP_MS) {
          await fs.promises.unlink(fullPath).catch(() => {});
          deleted++;
        }
        continue;
      }

      totalBytes += stat.size;
      files.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }

    if (totalBytes <= limit) {
      return { deleted, remainingBytes: totalBytes };
    }

    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      if (totalBytes <= limit) break;
      try {
        await fs.promises.unlink(file.fullPath);
        totalBytes -= file.size;
        deleted++;
      } catch {
        // Ignore entries removed concurrently.
      }
    }

    return { deleted, remainingBytes: totalBytes };
  }

  return {
    getImageResponse,
    pruneCache,
    isAllowedImagePath,
    isAllowedAppPath,
    isAllowedMediaPath,
    isAllowedLod,
    computeCacheKey,
    readDiskCache,
    cacheDir,
  };
}
