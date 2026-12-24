// =============================================================================
// main/kra.js — Lazy image extractor for Krita (.kra) ZIP archives
// =============================================================================
// Reads only the archive's Central Directory via yauzl and streams a single
// root image entry (mergedimage.png or preview.png), avoiding loading huge
// layer payloads into memory.

const yauzl = require("yauzl");

const MAX_ENTRY_BYTES = 200 * 1024 * 1024; // 200 MB safety ceiling against malformed entries.
const MERGED_ENTRY = "mergedimage.png";
const PREVIEW_ENTRY = "preview.png";

function normalizeRootEntry(fileName) {
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
    return null;
  }
  const lower = fileName.toLowerCase();
  if (lower === MERGED_ENTRY || lower === PREVIEW_ENTRY) {
    return lower;
  }
  return null;
}

function readEntryBuffer(zipfile, entry) {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
      reject(new Error(`Krita entry "${entry.fileName}" exceeds size limit (${entry.uncompressedSize} bytes)`));
      return;
    }

    zipfile.openReadStream(entry, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let failed = false;

      stream.on("data", (chunk) => {
        if (failed) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_ENTRY_BYTES) {
          failed = true;
          stream.destroy(new Error(`Krita entry "${entry.fileName}" exceeded ${MAX_ENTRY_BYTES} bytes while streaming`));
          return;
        }
        chunks.push(chunk);
      });

      stream.on("error", (streamErr) => {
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
 *
 * @param {string} kraPath Absolute path to the .kra file.
 * @param {{ preferPreview?: boolean }} [options]
 * @returns {Promise<{ buffer: Buffer, mime: string, entryName: "mergedimage.png" | "preview.png" }>}
 */
function extractKraImage(kraPath, { preferPreview = false } = {}) {
  const preferred = preferPreview ? PREVIEW_ENTRY : MERGED_ENTRY;
  const fallback = preferPreview ? MERGED_ENTRY : PREVIEW_ENTRY;

  return new Promise((resolve, reject) => {
    yauzl.open(kraPath, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (openErr, zipfile) => {
      if (openErr) {
        reject(openErr);
        return;
      }

      let settled = false;
      let reading = false;
      let fallbackEntry = null;

      const closeZip = () => {
        try {
          zipfile.close();
        } catch {
          // Archive may already be closed.
        }
      };

      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        closeZip();
        resolve(value);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        closeZip();
        reject(err);
      };

      const readAndFinish = (entry, entryName) => {
        reading = true;
        readEntryBuffer(zipfile, entry)
          .then((buffer) => finishResolve({ buffer, mime: "image/png", entryName }))
          .catch(finishReject);
      };

      zipfile.on("error", (err) => {
        if (!settled) finishReject(err);
      });

      zipfile.on("entry", (entry) => {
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

module.exports = {
  extractKraImage,
  MAX_ENTRY_BYTES,
};
