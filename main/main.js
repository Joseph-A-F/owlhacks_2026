// =============================================================================
// main/main.js — Electron's MAIN process
// =============================================================================
// This side has access to the real filesystem. The renderer (the UI) never
// touches fs directly; it asks this file to do safe, specific operations via
// IPC. Keeping that boundary makes the project easier to understand and safer.

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const { extractAppIcon, isAppBundlePath } = require("./appIcon");
const { extractKraImage } = require("./kra");
const { createMediaService } = require("./media");

const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".kra"];
const TEXT_EXT = [".txt", ".md", ".js", ".json", ".css", ".html", ".ts", ".log", ".csv"];
const STATE_FILE = ".bubble-state.json";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "bubble-media",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);
const TEMPLATE_ASSETS_DIR = [
  path.join(__dirname, "../../template-assets"),
  path.join(__dirname, "../template-assets"),
  path.join(__dirname, "template-assets"),
  path.join(app.getAppPath(), "template-assets")
].find((p) => fs.existsSync(p)) || path.join(__dirname, "template-assets");

function isDirectoryEntry(entry, fullPath) {
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink() && isAppBundlePath(fullPath)) {
    try {
      return fs.statSync(fullPath).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function classify(fullPath, isDirectory) {
  if (isDirectory) {
    return isAppBundlePath(fullPath) ? "app" : "folder";
  }
  const ext = path.extname(fullPath).toLowerCase();
  if (IMAGE_EXT.includes(ext)) return "image";
  if (TEXT_EXT.includes(ext)) return "text";
  return "other";
}

function getUserDataFile(fileName) {
  return path.join(app.getPath("userData"), fileName);
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function readShortcuts() {
  const shortcuts = readJsonFile(getUserDataFile("shortcuts.json"), []);
  return Array.isArray(shortcuts) ? shortcuts : [];
}

function writeShortcuts(shortcuts) {
  writeJsonFile(getUserDataFile("shortcuts.json"), shortcuts);
}

function readLayouts() {
  const layouts = readJsonFile(getUserDataFile("layouts.json"), {});
  return layouts && typeof layouts === "object" && !Array.isArray(layouts) ? layouts : {};
}

function writeLayouts(layouts) {
  writeJsonFile(getUserDataFile("layouts.json"), layouts);
}

function listFolder(folderPath) {
  const layouts = readLayouts();
  const folderState = layouts[folderPath] || { items: {}, order: [] };

  const entries = fs.readdirSync(folderPath, { withFileTypes: true })
    .filter((entry) => entry.name !== STATE_FILE)
    .map((entry) => {
      const fullPath = path.join(folderPath, entry.name);
      const type = classify(fullPath, isDirectoryEntry(entry, fullPath));
      const saved = folderState.items[entry.name] || {};
      const item = {
        name: entry.name,
        path: fullPath,
        type,
        x: Number.isFinite(saved.x) ? saved.x : null,
        y: Number.isFinite(saved.y) ? saved.y : null,
        width: Number.isFinite(saved.width) ? saved.width : 150,
        height: Number.isFinite(saved.height) ? saved.height : 150,
      };

      try {
        const stat = fs.statSync(fullPath);
        item.modifiedMs = Math.floor(stat.mtimeMs);
        if (type !== "folder") {
          item.size = stat.size;
        }
        if (type === "image") {
          item.version = `${Math.floor(stat.mtimeMs)}-${stat.size}`;
        }
      } catch {
        if (type === "image") {
          item.version = "";
        }
      }

      if (type === "text") {
        try {
          item.preview = fs.readFileSync(fullPath, "utf8").slice(0, 180);
        } catch {
          item.preview = "";
        }
      } else if (type === "app") {
        try {
          const plistPath = path.join(fullPath, "Contents", "Info.plist");
          const stat = fs.existsSync(plistPath) ? fs.statSync(plistPath) : fs.statSync(fullPath);
          item.version = `${Math.floor(stat.mtimeMs)}-${stat.size}`;
        } catch {
          item.version = "";
        }
      }
      return item;
    });

  // Preserve the user's saved order. New items are appended naturally.
  const byName = new Map(entries.map((item) => [item.name, item]));
  const ordered = [];
  for (const name of folderState.order || []) {
    if (byName.has(name)) {
      ordered.push(byName.get(name));
      byName.delete(name);
    }
  }
  for (const item of entries) {
    if (byName.has(item.name)) {
      ordered.push(item);
      byName.delete(item.name);
    }
  }
  return ordered;
}

function uniqueDestination(destFolder, originalName) {
  const ext = path.extname(originalName);
  const base = path.basename(originalName, ext);
  let destName = originalName;
  let counter = 1;
  while (fs.existsSync(path.join(destFolder, destName))) {
    destName = `${base} (${counter})${ext}`;
    counter++;
  }
  return path.join(destFolder, destName);
}

function copyEntryRecursive(sourcePath, destinationFolder) {
  const sourceStat = fs.statSync(sourcePath);
  const originalName = path.basename(sourcePath);
  const destinationPath = uniqueDestination(destinationFolder, originalName);

  if (sourceStat.isDirectory()) {
    fs.mkdirSync(destinationPath, { recursive: true });
    for (const child of fs.readdirSync(sourcePath)) {
      copyEntryRecursive(path.join(sourcePath, child), destinationPath);
    }
  } else {
    fs.copyFileSync(sourcePath, destinationPath);
  }
  return path.basename(destinationPath);
}

function createWindow() {
  const preloadPath = [
    path.join(__dirname, "../preload/preload.js"),
    path.join(__dirname, "preload.js")
  ].find((p) => fs.existsSync(p)) || path.join(__dirname, "preload.js");

  const win = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 400,
    minHeight: 400,
    titleBarStyle: 'hiddenInset',
    backgroundColor: "#012a3a",
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    const indexPath = [
      path.join(__dirname, "../renderer/index.html"),
      path.join(__dirname, "out/renderer/index.html"),
      path.join(app.getAppPath(), "out/renderer/index.html"),
      path.join(__dirname, "renderer/index.html")
    ].find((p) => fs.existsSync(p)) || path.join(__dirname, "renderer/index.html");
    win.loadFile(indexPath);
  }
}

// -----------------------------------------------------------------------------
// Filesystem IPC
// -----------------------------------------------------------------------------
ipcMain.handle("fs:deleteItem", async (_event, filePath) => {
  return shell.trashItem(filePath);
});


const MAX_FOLDER_SIZE_ENTRIES = 20000;

async function measureFolderSize(rootPath, maxEntries = MAX_FOLDER_SIZE_ENTRIES) {
  let totalBytes = 0;
  let visited = 0;
  const stack = [rootPath];

  while (stack.length > 0 && visited < maxEntries) {
    const currentDir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited++;
      const fullPath = path.join(currentDir, entry.name);
      try {
        const stat = await fs.promises.lstat(fullPath);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          stack.push(fullPath);
        } else if (stat.isFile()) {
          totalBytes += stat.size;
        }
      } catch {
        // Skip unreadable entries.
      }
    }
  }

  return totalBytes;
}

ipcMain.handle("fs:getFolderSizes", async (_event, folderPaths) => {
  if (!Array.isArray(folderPaths)) return {};
  const sizes = {};
  for (const folderPath of folderPaths) {
    if (typeof folderPath !== "string") continue;
    sizes[folderPath] = await measureFolderSize(folderPath);
  }
  return sizes;
});

ipcMain.handle("fs:list", async (_event, { folderPath }) => {
  return listFolder(folderPath);
});

ipcMain.handle("fs:readText", async (_event, filePath) => {
  return fs.readFileSync(filePath, "utf8");
});

ipcMain.handle("fs:createTemplate", async (_event, rootPath) => {
  const textLayout = {
    Documents: [
      { file: "welcome.txt", content: "Welcome to Bubble File Manager!\n\nTry resizing, dragging, renaming, and opening this file.\nYour layout is saved automatically." },
    ],
    Miscellaneous: [
      { file: "readme.txt", content: "Files that do not fit the image/text categories can live here.\n\nTry creating your own folders and dropping files into them." },
    ],
  };

  fs.mkdirSync(rootPath, { recursive: true });

  for (const folderName of ["Images", "Documents", "Miscellaneous"]) {
    fs.mkdirSync(path.join(rootPath, folderName), { recursive: true });
  }

  for (const [folderName, samples] of Object.entries(textLayout)) {
    for (const sample of samples) {
      const samplePath = path.join(rootPath, folderName, sample.file);
      if (!fs.existsSync(samplePath)) fs.writeFileSync(samplePath, sample.content);
    }
  }

  const imagesPath = path.join(rootPath, "Images");
  if (fs.existsSync(TEMPLATE_ASSETS_DIR)) {
    for (const fileName of fs.readdirSync(TEMPLATE_ASSETS_DIR)) {
      if (fileName === "README.txt") continue;
      const src = path.join(TEMPLATE_ASSETS_DIR, fileName);
      const dest = path.join(imagesPath, fileName);
      if (!fs.existsSync(dest)) fs.copyFileSync(src, dest);
    }
  }

  return rootPath;
});

ipcMain.handle("dialog:chooseFolder", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle("dialog:chooseFiles", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openFile", "multiSelections"] });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle("fs:copyEntriesInto", async (_event, { destFolder, sourcePaths }) => {
  return sourcePaths.map((sourcePath) => copyEntryRecursive(sourcePath, destFolder));
});

ipcMain.handle("fs:saveLayout", async (_event, { folderPath, items }) => {
  const layouts = readLayouts();
  const folderItems = {};
  for (const item of items) {
    folderItems[item.name] = {
      x: Number.isFinite(item.x) ? Math.round(item.x) : null,
      y: Number.isFinite(item.y) ? Math.round(item.y) : null,
      width: Number.isFinite(item.width) ? Math.round(item.width) : 150,
      height: Number.isFinite(item.height) ? Math.round(item.height) : 150,
    };
  }
  layouts[folderPath] = {
    order: items.map((item) => item.name),
    items: folderItems,
  };
  writeLayouts(layouts);
  return true;
});

ipcMain.handle("shortcuts:get", async () => readShortcuts());

ipcMain.handle("shortcuts:save", async (_event, shortcuts) => {
  writeShortcuts(Array.isArray(shortcuts) ? shortcuts : []);
  return true;
});

ipcMain.handle("shell:openPath", async (_event, filePath) => shell.openPath(filePath));

// -----------------------------------------------------------------------------
// App Lifecycle
// -----------------------------------------------------------------------------
app.whenReady().then(() => {
  const mediaService = createMediaService({
    cacheDir: path.join(app.getPath("userData"), "thumb-cache"),
    nativeImage,
    extractKraImage,
    extractAppIcon,
    isAppBundlePath,
    imageExtensions: IMAGE_EXT,
  });

  protocol.handle("bubble-media", async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const filePath = url.searchParams.get("path");
    const lod = url.searchParams.get("lod") || "512";

    if (!filePath || !mediaService.isAllowedMediaPath(filePath)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!mediaService.isAllowedLod(lod)) {
      return new Response("Bad Request", { status: 400 });
    }

    try {
      const { buffer, mime } = await mediaService.getImageResponse(filePath, lod);
      return new Response(buffer, {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : error?.code === "ENOENT" ? 404 : 500;
      console.error("bubble-media error:", filePath, error);
      return new Response(status === 404 ? "Not Found" : status === 403 ? "Forbidden" : "Media Error", { status });
    }
  });

  // Non-blocking cache pruning so startup stays instant.
  mediaService.pruneCache().catch((err) => {
    console.warn("thumb-cache prune failed:", err);
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
