// =============================================================================
// main/appIcon.js — Icon extractor for macOS .app bundles
// =============================================================================
// Resolves the icon declared in Contents/Info.plist (CFBundleIconFile) or a
// fallback .icns inside Contents/Resources, extracts an embedded PNG chunk in
// pure JS for fast zero-subprocess loads, and falls back to /usr/bin/sips on
// macOS when an .icns contains only non-PNG payloads (e.g. JPEG2000).

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX_ICON_BYTES = 50 * 1024 * 1024; // 50 MB safety ceiling.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICNS_MAGIC = "icns";
const PREFERRED_ICNS_NAMES = ["appicon.icns", "icon.icns", "electron.icns"];
const DIRECT_IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

function isAppBundlePath(filePath) {
  return typeof filePath === "string" && filePath.length > 0 && path.extname(filePath).toLowerCase() === ".app";
}

function makeNotFoundError(message) {
  const err = new Error(message);
  err.status = 404;
  return err;
}

function decodeXmlEntities(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseIconFileFromXmlPlist(plistText) {
  const match = plistText.match(/<key>\s*CFBundleIconFile\s*<\/key>\s*<string>([^<]*)<\/string>/);
  if (!match) return null;
  const decoded = decodeXmlEntities(match[1]).trim();
  return decoded || null;
}

function execFileText(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

async function readBundleIconFileName(plistPath) {
  if (process.platform === "darwin") {
    try {
      const output = await execFileText("/usr/bin/plutil", [
        "-extract",
        "CFBundleIconFile",
        "raw",
        "-o",
        "-",
        plistPath,
      ]);
      const name = output.trim();
      if (name) return name;
      return null;
    } catch (err) {
      // Fall through to XML parsing only if plutil is missing; otherwise the key is absent or plist is unreadable.
      if (err?.code !== "ENOENT") {
        return null;
      }
    }
  }

  try {
    const raw = await fs.promises.readFile(plistPath);
    if (raw.subarray(0, 6).toString("ascii") === "bplist") {
      return null;
    }
    return parseIconFileFromXmlPlist(raw.toString("utf8"));
  } catch {
    return null;
  }
}

async function resolveSafeResourceFile(resourcesDir, relativeName) {
  if (!relativeName || typeof relativeName !== "string") return null;
  const baseDir = path.resolve(resourcesDir);
  const candidate = path.resolve(baseDir, relativeName);
  if (!candidate.startsWith(baseDir + path.sep)) {
    return null;
  }
  try {
    const stat = await fs.promises.stat(candidate);
    return stat.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

async function resolveAppIconPath(appPath) {
  const contentsDir = path.join(appPath, "Contents");
  const plistPath = path.join(contentsDir, "Info.plist");
  const resourcesDir = path.join(contentsDir, "Resources");

  const declaredName = await readBundleIconFileName(plistPath);
  if (declaredName) {
    const exactMatch = await resolveSafeResourceFile(resourcesDir, declaredName);
    if (exactMatch) {
      return { iconPath: exactMatch, ext: path.extname(exactMatch).toLowerCase() };
    }
    if (!path.extname(declaredName)) {
      const withIcns = await resolveSafeResourceFile(resourcesDir, `${declaredName}.icns`);
      if (withIcns) {
        return { iconPath: withIcns, ext: ".icns" };
      }
    }
  }

  // Fallback: scan Contents/Resources for .icns files.
  let entries;
  try {
    entries = await fs.promises.readdir(resourcesDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const icnsCandidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".icns")) continue;
    const fullPath = path.join(resourcesDir, entry.name);
    let size = 0;
    try {
      size = (await fs.promises.stat(fullPath)).size;
    } catch {
      continue;
    }
    const preferredIdx = PREFERRED_ICNS_NAMES.indexOf(lower);
    icnsCandidates.push({
      fullPath,
      size,
      priority: preferredIdx === -1 ? PREFERRED_ICNS_NAMES.length : preferredIdx,
    });
  }

  if (icnsCandidates.length === 0) return null;
  icnsCandidates.sort((a, b) => a.priority - b.priority || b.size - a.size);
  return { iconPath: icnsCandidates[0].fullPath, ext: ".icns" };
}

function readPngDimensions(buffer) {
  // Minimum PNG header: 8-byte signature + 4-byte length + "IHDR" + width(4) + height(4) = 24 bytes.
  if (buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

function extractPngFromIcnsBuffer(buffer, targetSize = 1024) {
  if (buffer.length < 8 || buffer.subarray(0, 4).toString("ascii") !== ICNS_MAGIC) {
    return null;
  }

  const entries = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32BE(offset + 4);
    if (chunkLength < 8 || offset + chunkLength > buffer.length) {
      break;
    }
    const payload = buffer.subarray(offset + 8, offset + chunkLength);
    const dims = readPngDimensions(payload);
    if (dims) {
      entries.push({
        buffer: payload,
        maxSide: Math.max(dims.width, dims.height),
      });
    }
    offset += chunkLength;
  }

  if (entries.length === 0) return null;

  // Prefer the smallest PNG at or above targetSize to avoid unnecessary downscaling.
  const largeEnough = entries.filter((entry) => entry.maxSide >= targetSize);
  if (largeEnough.length > 0) {
    largeEnough.sort((a, b) => a.maxSide - b.maxSide);
    return Buffer.from(largeEnough[0].buffer);
  }

  entries.sort((a, b) => b.maxSide - a.maxSide);
  return Buffer.from(entries[0].buffer);
}

async function convertIcnsWithSips(icnsPath) {
  if (process.platform !== "darwin") {
    return null;
  }
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bubble-appicon-"));
  const outPath = path.join(tmpDir, "icon.png");
  try {
    await execFileText("/usr/bin/sips", ["-s", "format", "png", icnsPath, "--out", outPath]);
    const buffer = await fs.promises.readFile(outPath);
    if (buffer.length === 0 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return null;
    }
    return buffer;
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extract an icon image stored inside a macOS .app bundle.
 *
 * @param {string} appPath Absolute path to the .app bundle directory.
 * @param {{ targetSize?: number }} [options]
 * @returns {Promise<{ buffer: Buffer, mime: string, iconPath: string }>}
 */
async function extractAppIcon(appPath, { targetSize = 1024 } = {}) {
  const resolved = await resolveAppIconPath(appPath);
  if (!resolved) {
    throw makeNotFoundError(`No icon file found in app bundle "${appPath}"`);
  }

  const { iconPath, ext } = resolved;
  const stat = await fs.promises.stat(iconPath);
  if (!stat.isFile()) {
    throw makeNotFoundError(`Resolved icon path is not a file: "${iconPath}"`);
  }
  if (stat.size > MAX_ICON_BYTES) {
    throw new Error(`App icon "${iconPath}" exceeds size limit (${stat.size} bytes)`);
  }

  if (DIRECT_IMAGE_MIME[ext]) {
    const buffer = await fs.promises.readFile(iconPath);
    return { buffer, mime: DIRECT_IMAGE_MIME[ext], iconPath };
  }

  if (ext !== ".icns") {
    throw makeNotFoundError(`Unsupported icon format "${ext}" in app bundle "${appPath}"`);
  }

  const icnsBuffer = await fs.promises.readFile(iconPath);
  const embeddedPng = extractPngFromIcnsBuffer(icnsBuffer, targetSize);
  if (embeddedPng) {
    return { buffer: embeddedPng, mime: "image/png", iconPath };
  }

  const convertedPng = await convertIcnsWithSips(iconPath);
  if (convertedPng) {
    return { buffer: convertedPng, mime: "image/png", iconPath };
  }

  throw makeNotFoundError(`Unable to extract PNG icon from "${iconPath}"`);
}

module.exports = {
  isAppBundlePath,
  resolveAppIconPath,
  extractPngFromIcnsBuffer,
  extractAppIcon,
  MAX_ICON_BYTES,
};
