// =============================================================================
// main/kra.ts — Lazy image extractor for Krita (.kra) ZIP archives
// =============================================================================
// Reads only the archive's Central Directory via yauzl and streams a single
// root image entry (mergedimage.png or preview.png), avoiding loading huge
// layer payloads into memory.

import * as yauzl from "yauzl";

export type KraEntryName = "mergedimage.png" | "preview.png";

export interface ExtractKraOptions {
  preferPreview?: boolean;
}

export interface KraImageResult {
  buffer: Buffer;
  mime: "image/png";
  entryName: KraEntryName;
}

export const MAX_ENTRY_BYTES = 200 * 1024 * 1024; // 200 MB safety ceiling against malformed entries.
const MERGED_ENTRY: KraEntryName = "mergedimage.png";
const PREVIEW_ENTRY: KraEntryName = "preview.png";

function normalizeRootEntry(fileName: string): KraEntryName | null {
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
    return null;
  }
  const lower = fileName.toLowerCase();
  if (lower === MERGED_ENTRY || lower === PREVIEW_ENTRY) {
    return lower;
  }
  return null;
}

function readEntryBuffer(zipfile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
      reject(new Error(`Krita entry "${entry.fileName}" exceeds size limit (${entry.uncompressedSize} bytes)`));
      return;
    }

    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`Failed to open stream for Krita entry "${entry.fileName}"`));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let failed = false;

      stream.on("data", (chunk: Buffer) => {
        if (failed) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_ENTRY_BYTES) {
          failed = true;
          stream.destroy(new Error(`Krita entry "${entry.fileName}" exceeded ${MAX_ENTRY_BYTES} bytes while streaming`));
          return;
        }
        chunks.push(chunk);
      });

      stream.on("error", (streamErr: Error) => {
        if (failed) {
          reject(streamErr);
          return;
        }
        failed = true;
        reject(streamErr);
      });

      stream.on("end", () => {
        if (!failed) {
          resolve(Buffer.concat(chunks, totalBytes));
        }
      });
    });
  });
}

/**
 * Extract mergedimage.png or preview.png from a Krita (.kra) ZIP archive.
 */
export function extractKraImage(
  kraPath: string,
  { preferPreview = false }: ExtractKraOptions = {},
): Promise<KraImageResult> {
  const preferred: KraEntryName = preferPreview ? PREVIEW_ENTRY : MERGED_ENTRY;
  const fallback: KraEntryName = preferPreview ? MERGED_ENTRY : PREVIEW_ENTRY;

  return new Promise((resolve, reject) => {
    yauzl.open(kraPath, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new Error(`Failed to open Krita archive "${kraPath}"`));
        return;
      }

      let settled = false;
      let reading = false;
      let fallbackEntry: yauzl.Entry | null = null;

      const closeZip = (): void => {
        try {
          zipfile.close();
        } catch {
          // Archive may already be closed.
        }
      };

      const finishResolve = (value: KraImageResult): void => {
        if (settled) return;
        settled = true;
        closeZip();
        resolve(value);
      };

      const finishReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        closeZip();
        reject(err);
      };

      const readAndFinish = (entry: yauzl.Entry, entryName: KraEntryName): void => {
        reading = true;
        readEntryBuffer(zipfile, entry)
          .then((buffer) => finishResolve({ buffer, mime: "image/png", entryName }))
          .catch(finishReject);
      };

      zipfile.on("error", (err: Error) => {
        if (!settled) finishReject(err);
      });

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled || reading) return;
        const normalized = normalizeRootEntry(entry.fileName);

        if (normalized === preferred) {
          readAndFinish(entry, normalized);
          return;
        }
        if (normalized === fallback && !fallbackEntry) {
          fallbackEntry = entry;
        }

        zipfile.readEntry();
      });

      zipfile.on("end", () => {
        if (settled || reading) return;
        if (fallbackEntry) {
          readAndFinish(fallbackEntry, fallback);
          return;
        }
        finishReject(new Error(`No ${MERGED_ENTRY} or ${PREVIEW_ENTRY} found in "${kraPath}"`));
      });

      zipfile.readEntry();
    });
  });
}
