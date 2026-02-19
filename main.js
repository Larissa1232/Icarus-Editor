const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');

const decodeDXT = require('decode-dxt');
const { PNG } = require('pngjs');

const { BinParser } = require('./core/binParser');
const { BinWriter } = require('./core/binWriter');
const { SxbParser } = require('./core/sxbParser');

/** @type {BrowserWindow | null} */
let mainWindow = null;

const CONFIG_FILE = () => path.join(app.getPath('userData'), 'icarus-config.json');

/** @type {string} */
let cachedGameDir = '';

/** @type {Map<string, { mtimeMs: number, dataUrl: string }>} */
const iconCache = new Map();

function readConfigSync() {
  try {
    const txt = fsSync.readFileSync(CONFIG_FILE(), 'utf8');
    const json = JSON.parse(txt);
    return json && typeof json === 'object' ? json : {};
  } catch {
    return {};
  }
}

async function readConfig() {
  try {
    const txt = await fs.readFile(CONFIG_FILE(), 'utf8');
    const json = JSON.parse(txt);
    return json && typeof json === 'object' ? json : {};
  } catch {
    return {};
  }
}

async function writeConfig(next) {
  const safe = next && typeof next === 'object' ? next : {};
  await fs.mkdir(path.dirname(CONFIG_FILE()), { recursive: true });
  await fs.writeFile(CONFIG_FILE(), JSON.stringify(safe, null, 2), 'utf8');
}

function normalizeRelative(relativePath) {
  const rel = String(relativePath || '').replaceAll('\\', '/');
  const parts = rel.split('/').filter(Boolean);
  return parts.join(path.sep);
}

function resolveGamePathSync(relativePath) {
  if (!cachedGameDir) {
    const cfg = readConfigSync();
    cachedGameDir = typeof cfg?.gameDir === 'string' ? cfg.gameDir : '';
  }
  if (!cachedGameDir) return '';
  const rel = normalizeRelative(relativePath);
  return path.resolve(cachedGameDir, rel);
}

function isPathInside(parent, child) {
  const p = path.resolve(String(parent || ''));
  const c = path.resolve(String(child || ''));
  if (!p || !c) return false;
  const pNorm = p.endsWith(path.sep) ? p : p + path.sep;
  return c === p || c.startsWith(pNorm);
}

function normalizeGameDirSelection(selectedDir) {
  const original = path.resolve(String(selectedDir || ''));
  if (!original) return '';

  // Users often select a deep folder like: ...\libs\ui\resources\textures\slot_icons
  // Our relative paths start with "libs/...", so we need the directory that *contains* "libs".
  let current = original;
  for (let i = 0; i < 16; i++) {
    try {
      const libsPath = path.join(current, 'libs');
      if (fsSync.existsSync(libsPath) && fsSync.statSync(libsPath).isDirectory()) {
        return current;
      }
    } catch {
      // ignore
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }

  return original;
}

function ddsFourCC(buffer) {
  // DDS_HEADER.ddspf.dwFourCC is at offset 84
  return buffer.toString('ascii', 84, 88);
}

function decodeDdsToRgba(ddsBuffer) {
  if (!Buffer.isBuffer(ddsBuffer)) throw new Error('Expected Buffer');
  if (ddsBuffer.length < 128) throw new Error('DDS too small');
  if (ddsBuffer.toString('ascii', 0, 4) !== 'DDS ') throw new Error('Invalid DDS magic');

  const height = ddsBuffer.readUInt32LE(12);
  const width = ddsBuffer.readUInt32LE(16);
  if (!width || !height || width > 16384 || height > 16384) throw new Error(`Invalid DDS size ${width}x${height}`);

  const fourCC = ddsFourCC(ddsBuffer);
  if (fourCC === 'DX10') throw new Error('DX10 DDS not supported');

  /** @type {string} */
  let format;
  if (fourCC === 'DXT1') format = decodeDXT.dxt1;
  else if (fourCC === 'DXT3') format = decodeDXT.dxt3;
  else if (fourCC === 'DXT5') format = decodeDXT.dxt5;
  else throw new Error(`Unsupported DDS fourCC: ${fourCC}`);

  // decode-dxt expects a DataView over the raw DXT bytes (not a Node Buffer).
  const u8 = new Uint8Array(ddsBuffer.buffer, ddsBuffer.byteOffset + 128, ddsBuffer.byteLength - 128);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const rgba = decodeDXT(dv, width, height, format);
  return { width, height, rgba: Buffer.from(rgba) };
}

function rgbaToPngDataUrl(width, height, rgbaBuffer) {
  const png = new PNG({ width, height });
  rgbaBuffer.copy(png.data);
  const out = PNG.sync.write(png);
  return `data:image/png;base64,${out.toString('base64')}`;
}

function getFocusedWindow() {
  return BrowserWindow.getFocusedWindow() || mainWindow;
}

function sendMenuCommand(command) {
  const win = getFocusedWindow();
  if (!win) return;
  win.webContents.send(command);
}

function createMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open BIN',
          accelerator: 'Ctrl+O',
          click: () => sendMenuCommand('menu:open')
        },
        {
          label: 'Save BIN',
          accelerator: 'Ctrl+S',
          click: () => sendMenuCommand('menu:save')
        },
        { type: 'separator' },
        { role: process.platform === 'darwin' ? 'close' : 'quit' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    backgroundColor: '#0b0f14',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    const lvl = ['LOG', 'WARN', 'ERROR'][Math.max(0, Math.min(2, (level || 0) - 1))] || String(level);
    // Keep it compact but useful
    // eslint-disable-next-line no-console
    console.log(`[renderer:${lvl}] ${message} (${sourceId}:${line})`);
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    // eslint-disable-next-line no-console
    console.log(`[renderer:LOAD_FAIL] ${errorCode} ${errorDescription} ${validatedURL}`);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    // eslint-disable-next-line no-console
    console.log(`[renderer:GONE] reason=${details?.reason} exitCode=${details?.exitCode}`);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function backupPathFor(originalPath) {
  const abs = String(originalPath || '');
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  const ext = path.extname(base) || '';
  const stem = ext ? base.slice(0, -ext.length) : base;

  const stamp = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const suffix = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
  const out = `${stem}.backup-${suffix}${ext || '.bak'}`;
  return path.join(dir, out);
}

async function statSizeOrZero(filePath) {
  try {
    const st = await fs.stat(filePath);
    return Number(st.size) || 0;
  } catch {
    return 0;
  }
}

function validateOutputSize(outSize, { originalSize = 0 } = {}) {
  if (!Number.isFinite(outSize) || outSize <= 0) throw new Error('Invalid output buffer size');
  // Hard upper bound to avoid accidental corruption/DoS.
  if (outSize > 1024 * 1024 * 1024) throw new Error(`Refusing to write very large file (${outSize} bytes)`);

  // Soft sanity: if we have an original, reject only *extreme* changes.
  if (originalSize > 0) {
    const ratio = outSize / originalSize;
    if (ratio < 0.05 || ratio > 20) {
      throw new Error(`Output size sanity check failed (original ${originalSize} bytes, new ${outSize} bytes)`);
    }
  }
}

function registerIpc() {
  ipcMain.handle('dialog:openFile', async () => {
    const win = getFocusedWindow();
    const result = await dialog.showOpenDialog(win, {
      title: 'Open BIN',
      properties: ['openFile'],
      filters: [
        { name: 'BIN', extensions: ['bin'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePaths?.length) {
      return { canceled: true, filePath: null };
    }

    return { canceled: false, filePath: result.filePaths[0] };
  });

  ipcMain.handle('dialog:saveFile', async (_event, { defaultPath } = {}) => {
    const win = getFocusedWindow();
    const result = await dialog.showSaveDialog(win, {
      title: 'Save BIN',
      defaultPath: defaultPath || undefined,
      filters: [
        { name: 'BIN', extensions: ['bin'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePath) {
      return { canceled: true, filePath: null };
    }

    return { canceled: false, filePath: result.filePath };
  });

  ipcMain.handle('dialog:openSxbFile', async () => {
    const win = getFocusedWindow();
    const result = await dialog.showOpenDialog(win, {
      title: 'Open SXB (String Table)',
      properties: ['openFile'],
      filters: [
        { name: 'SXB', extensions: ['sxb'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePaths?.length) {
      return { canceled: true, filePath: null };
    }
    return { canceled: false, filePath: result.filePaths[0] };
  });

  ipcMain.handle('bin:load', async (_event, { filePath }) => {
    if (!filePath) throw new Error('Missing filePath');

    const fileBuffer = await fs.readFile(filePath);
    const parser = new BinParser();
    const parsed = parser.parse(fileBuffer);
    return {
      filePath,
      data: parser.toJSON(parsed)
    };
  });

  ipcMain.handle('bin:previewSave', async (_event, { filePath, data }) => {
    if (!data) throw new Error('Missing data');

    const writer = new BinWriter();
    const outBuffer = writer.buildBuffer(data);
    const outSize = outBuffer.length;
    const originalSize = filePath ? await statSizeOrZero(filePath) : 0;

    // validate here too so the UI can fail fast
    validateOutputSize(outSize, { originalSize });

    return { outSize, originalSize };
  });

  ipcMain.handle('bin:save', async (_event, { filePath, data }) => {
    if (!filePath) throw new Error('Missing filePath');
    if (!data) throw new Error('Missing data');

    const writer = new BinWriter();
    const outBuffer = writer.buildBuffer(data);

    const originalSize = await statSizeOrZero(filePath);
    validateOutputSize(outBuffer.length, { originalSize });

    // Automatic backup before overwrite
    let backupPath = '';
    if (originalSize > 0) {
      backupPath = backupPathFor(filePath);
      await fs.copyFile(filePath, backupPath);
    }

    await fs.writeFile(filePath, outBuffer);
    return { ok: true, outSize: outBuffer.length, backupPath };
  });

  ipcMain.handle('sxb:load', async (_event, { filePath }) => {
    if (!filePath) throw new Error('Missing filePath');

    const fileBuffer = await fs.readFile(filePath);
    const parser = new SxbParser();
    const parsed = parser.parse(fileBuffer);

    return {
      filePath,
      table: parsed.table,
      info: {
        entryCount: parsed.entries.length,
        encoding: parsed.format.encoding,
        offsetBase: parsed.format.offsetBase
      }
    };
  });

  ipcMain.handle('sxb:previewSave', async (_event, { filePath, edits }) => {
    if (!filePath) throw new Error('Missing filePath');

    const fileBuffer = await fs.readFile(filePath);
    const parser = new SxbParser();
    const parsed = parser.parse(fileBuffer);

    parser.applyEdits(parsed.entries, edits);
    const outBuffer = parser.buildBuffer({ format: parsed.format, entries: parsed.entries });

    const originalSize = fileBuffer.length;
    validateOutputSize(outBuffer.length, { originalSize });

    return { outSize: outBuffer.length, originalSize };
  });

  ipcMain.handle('sxb:save', async (_event, { filePath, edits }) => {
    if (!filePath) throw new Error('Missing filePath');

    const fileBuffer = await fs.readFile(filePath);
    const parser = new SxbParser();
    const parsed = parser.parse(fileBuffer);

    parser.applyEdits(parsed.entries, edits);
    const outBuffer = parser.buildBuffer({ format: parsed.format, entries: parsed.entries });

    validateOutputSize(outBuffer.length, { originalSize: fileBuffer.length });

    const backupPath = backupPathFor(filePath);
    await fs.copyFile(filePath, backupPath);
    await fs.writeFile(filePath, outBuffer);

    return { ok: true, outSize: outBuffer.length, backupPath };
  });

  ipcMain.handle('gameDir:get', async () => {
    const cfg = await readConfig();
    const v = cfg?.gameDir;
    cachedGameDir = typeof v === 'string' ? v : '';
    return cachedGameDir;
  });

  ipcMain.handle('gameDir:set', async (_event, { gameDir }) => {
    const cfg = await readConfig();
    cfg.gameDir = typeof gameDir === 'string' ? normalizeGameDirSelection(gameDir) : '';
    await writeConfig(cfg);
    cachedGameDir = cfg.gameDir;
    return { ok: true };
  });

  ipcMain.handle('gameDir:choose', async () => {
    const win = getFocusedWindow();
    const result = await dialog.showOpenDialog(win, {
      title: 'Select Icarus folder (contains libs)',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths?.length) {
      return { canceled: true, gameDir: '' };
    }

    const gameDir = normalizeGameDirSelection(result.filePaths[0]);
    const cfg = await readConfig();
    cfg.gameDir = gameDir;
    await writeConfig(cfg);
    cachedGameDir = gameDir;
    return { canceled: false, gameDir };
  });

  ipcMain.handle('path:resolveGamePath', async (_event, { relativePath }) => {
    const cfg = await readConfig();
    const gameDir = typeof cfg?.gameDir === 'string' ? cfg.gameDir : '';
    cachedGameDir = gameDir;
    if (!gameDir) return '';

    const rel = normalizeRelative(relativePath);
    return path.resolve(gameDir, rel);
  });

  ipcMain.on('path:resolveGamePathSync', (event, { relativePath }) => {
    event.returnValue = resolveGamePathSync(relativePath);
  });

  ipcMain.on('gameDir:getSync', (event) => {
    if (!cachedGameDir) {
      const cfg = readConfigSync();
      cachedGameDir = typeof cfg?.gameDir === 'string' ? cfg.gameDir : '';
    }
    event.returnValue = cachedGameDir;
  });

  ipcMain.handle('icon:ddsToPngDataUrl', async (_event, { relativePath }) => {
    const rel = String(relativePath || '').trim();
    if (!rel) return '';

    if (!cachedGameDir) {
      const cfg = await readConfig();
      cachedGameDir = typeof cfg?.gameDir === 'string' ? cfg.gameDir : '';
    }
    if (!cachedGameDir) return '';

    const abs = path.resolve(cachedGameDir, normalizeRelative(rel));
    if (!isPathInside(cachedGameDir, abs)) return '';

    try {
      const st = await fs.stat(abs);
      const cached = iconCache.get(abs);
      if (cached && cached.mtimeMs === st.mtimeMs) return cached.dataUrl;

      const dds = await fs.readFile(abs);
      const { width, height, rgba } = decodeDdsToRgba(dds);
      const dataUrl = rgbaToPngDataUrl(width, height, rgba);
      iconCache.set(abs, { mtimeMs: st.mtimeMs, dataUrl });
      return dataUrl;
    } catch {
      return '';
    }
  });
}

app.whenReady().then(() => {
  const cfg = readConfigSync();
  cachedGameDir = typeof cfg?.gameDir === 'string' ? cfg.gameDir : '';
  createMenu();
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
