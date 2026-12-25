/**
 * Authenticator Desktop — Electron wrapper around the real Authenticator
 * browser extension UI (Authenticator-Extension/Authenticator, MIT).
 *
 * The extension's webpack build output lives in ./ext (a copy of the
 * extension's `chrome/` build folder). This process:
 *  - serves ./ext over a tiny localhost HTTP server (so XHR/fetch/WASM
 *    inside the extension pages behave like extension pages),
 *  - owns persistent storage: chrome.storage.local / sync are JSON files
 *    in the app user-data folder, chrome.storage.session is in-memory,
 *  - runs the extension's real background script (dist/background.js)
 *    in a hidden window, so popup<->background messaging works,
 *  - shims the remaining chrome.* APIs via IPC (see preload.js).
 */
"use strict";

const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  screen,
  desktopCapturer,
} = require("electron");
const http = require("http");
const fs = require("fs");
const path = require("path");

const EXT_DIR = path.join(__dirname, "ext");
const USER_DATA = app.getPath("userData");
const STORAGE_FILE = path.join(USER_DATA, "storage.json");
const DESKTOP_SETTINGS_FILE = path.join(USER_DATA, "desktop-settings.json");

/* ------------------------------------------------------------------ */
/* Desktop settings: manual UI language override                       */
/*                                                                     */
/* "" means follow the system locale. A non-empty value is a folder    */
/* name under ext/_locales (e.g. "zh_TW"). Kept in its own file so     */
/* clearing/migrating extension storage cannot wipe the choice.        */
/* ------------------------------------------------------------------ */
let languagePreference = "";

function availableLanguages() {
  try {
    return fs
      .readdirSync(path.join(EXT_DIR, "_locales"), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          fs.existsSync(
            path.join(EXT_DIR, "_locales", entry.name, "messages.json")
          )
      )
      .map((entry) => entry.name);
  } catch (e) {
    return ["en"];
  }
}

function loadDesktopSettings() {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(DESKTOP_SETTINGS_FILE, "utf8")
    );
    if (
      parsed &&
      typeof parsed.language === "string" &&
      availableLanguages().includes(parsed.language)
    ) {
      languagePreference = parsed.language;
    }
  } catch (e) {
    // No settings file yet — follow the system locale.
  }
}

function saveDesktopSettings() {
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    DESKTOP_SETTINGS_FILE,
    JSON.stringify({ language: languagePreference })
  );
}

function effectiveLocale() {
  return languagePreference || app.getLocale();
}

/* ------------------------------------------------------------------ */
/* Persistent storage: chrome.storage.local / chrome.storage.sync      */
/* ------------------------------------------------------------------ */
let store = { local: {}, sync: {} };

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORAGE_FILE, "utf8"));
    if (parsed && typeof parsed === "object") {
      if (parsed.local && typeof parsed.local === "object") {
        store.local = parsed.local;
      }
      if (parsed.sync && typeof parsed.sync === "object") {
        store.sync = parsed.sync;
      }
    }
  } catch (e) {
    // No storage file yet — start empty.
  }
}

let saveTimer = null;
function saveStoreSoon() {
  if (saveTimer) {
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(USER_DATA, { recursive: true });
      fs.writeFileSync(STORAGE_FILE, JSON.stringify(store));
    } catch (e) {
      console.error("Failed to save storage:", e);
    }
  }, 200);
}

/** chrome.storage.get semantics: null/undefined -> all; string -> one key;
 *  array -> subset; object -> keys with defaults. */
function storageGet(area, keys) {
  const data = area === "session" ? sessionStore : store[area] || {};
  if (keys === null || keys === undefined) {
    return { ...data };
  }
  if (typeof keys === "string") {
    return keys in data ? { [keys]: data[keys] } : {};
  }
  if (Array.isArray(keys)) {
    const out = {};
    for (const k of keys) {
      if (k in data) {
        out[k] = data[k];
      }
    }
    return out;
  }
  if (typeof keys === "object") {
    const out = {};
    for (const k of Object.keys(keys)) {
      out[k] = k in data ? data[k] : keys[k];
    }
    return out;
  }
  return { ...data };
}

function storageSet(area, items) {
  if (area === "session") {
    Object.assign(sessionStore, items);
    return;
  }
  Object.assign(store[area], items);
  saveStoreSoon();
}

function storageRemove(area, keys) {
  const list = Array.isArray(keys) ? keys : [keys];
  if (area === "session") {
    for (const k of list) {
      delete sessionStore[k];
    }
    return;
  }
  for (const k of list) {
    delete store[area][k];
  }
  saveStoreSoon();
}

function storageClear(area) {
  if (area === "session") {
    for (const k of Object.keys(sessionStore)) {
      delete sessionStore[k];
    }
    return;
  }
  store[area] = {};
  saveStoreSoon();
}

/* Session storage lives only in memory (per app run). */
const sessionStore = {};

/* ------------------------------------------------------------------ */
/* Alarms (chrome.alarms) — timers in main, fired to all windows       */
/* ------------------------------------------------------------------ */
const alarmTimers = new Map();

function fireAlarm(name) {
  alarmTimers.delete(name);
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("authenticator:alarm", name);
  }
}

/* ------------------------------------------------------------------ */
/* Local static server for ./ext                                       */
/* ------------------------------------------------------------------ */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

let serverBase = "";
let server = null;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      try {
        const urlPath = decodeURIComponent(
          new URL(req.url, "http://127.0.0.1").pathname
        );
        let filePath = path.normalize(path.join(EXT_DIR, urlPath));
        if (!filePath.startsWith(EXT_DIR)) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (filePath.endsWith(path.sep)) {
          filePath = path.join(filePath, "index.html");
        }
        fs.readFile(filePath, (err, data) => {
          if (err) {
            res.writeHead(404);
            res.end("Not found");
            return;
          }
          res.writeHead(200, {
            "Content-Type":
              MIME[path.extname(filePath).toLowerCase()] ||
              "application/octet-stream",
          });
          res.end(data);
        });
      } catch (e) {
        res.writeHead(500);
        res.end();
      }
    });
    server.listen(0, "127.0.0.1", () => {
      serverBase = `http://127.0.0.1:${server.address().port}`;
      process.env.AUTHENTICATOR_EXT_BASE = serverBase;
      resolve();
    });
  });
}

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */
let mainWindow = null;
let backgroundWindow = null;

function createWindow(url, opts) {
  const win = new BrowserWindow({
    width: (opts && opts.width) || 400,
    height: (opts && opts.height) || 660,
    minWidth: 320,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      // NOTE: contextIsolation must stay OFF: Electron already defines an
      // (empty) window.chrome, and contextBridge refuses to expose an API
      // on top of an existing window property. With isolation off, the
      // preload replaces window.chrome with our shim before any page
      // script runs. nodeIntegration stays off, so page code still has
      // no Node access; the app only ever loads its own local pages
      // (external links open in the system browser).
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadURL(url);
  win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    console.log(`[renderer:${level}] ${message} (${sourceId}:${line})`);
  });
  win.webContents.on("did-fail-load", (_e, code, desc, failedUrl) => {
    console.error(`[renderer] failed to load ${failedUrl}: ${code} ${desc}`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    console.error("[renderer] process gone:", JSON.stringify(details));
  });
  win.webContents.on("preload-error", (_e, preloadPath, error) => {
    console.error(`[renderer] preload error ${preloadPath}:`, error);
  });
  win.once("ready-to-show", () => {
    if (opts && opts.show === false) {
      return;
    }
    win.show();
  });
  win.on("closed", () => {
    if (win === mainWindow) {
      mainWindow = null;
    }
    if (win === backgroundWindow) {
      backgroundWindow = null;
    }
    const visible = BrowserWindow.getAllWindows().filter((w) =>
      w.isVisible()
    );
    if (visible.length === 0) {
      app.quit();
    }
  });
  return win;
}

/* Downloads triggered by the extension (e.g. backup export) get a
 * "Save as" dialog instead of silently landing in Downloads. */
function setupDownloads() {
  const ses = require("electron").session;
  ses.defaultSession.on("will-download", (event, item) => {
    const fileName = item.getFilename();
    const savePath = dialog.showSaveDialogSync({
      defaultPath: fileName,
      title: "Save backup",
    });
    if (savePath) {
      item.setSavePath(savePath);
    } else {
      item.cancel();
    }
  });
}

/* Let the extension's "Sync Clock with Google" XHR read the Date header
 * of https://www.google.com/generate_204: add a CORS allow-origin header
 * to that one response. Nothing else is affected. */
function setupWebRequest() {
  const ses = require("electron").session;
  ses.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.url.startsWith("https://www.google.com/generate_204")) {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "access-control-allow-origin": ["*"],
        },
      });
    } else {
      callback({});
    }
  });
}

/* ------------------------------------------------------------------ */
/* IPC: storage / runtime messaging / windows / misc                    */
/* ------------------------------------------------------------------ */
function setupIpc() {
  // Synchronous channels used by the preload (needed before any page
  // script runs). Note: ipcMain.handle is async-only, so sync calls
  // need ipcMain.on handlers.
  ipcMain.on("get-server-base", (event) => {
    event.returnValue = serverBase;
  });
  ipcMain.on("get-locale", (event) => {
    event.returnValue = effectiveLocale();
  });
  ipcMain.on("get-language-preference", (event) => {
    event.returnValue = languagePreference;
  });

  ipcMain.handle("get-server-base", () => serverBase);
  ipcMain.handle("get-locale", () => effectiveLocale());
  ipcMain.handle("get-language-preference", () => languagePreference);
  ipcMain.handle("set-language", (_e, language) => {
    const next = typeof language === "string" ? language : "";
    if (next !== "" && !availableLanguages().includes(next)) {
      return false;
    }
    if (next === languagePreference) {
      return true;
    }
    languagePreference = next;
    saveDesktopSettings();
    // The UI reads its messages once at startup (chrome.i18n), so reload
    // every window to apply the new language immediately. Deferred so
    // this invoke can return before the sender page goes away.
    setTimeout(() => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.reload();
        }
      }
    }, 50);
    return true;
  });

  ipcMain.handle("storage-get", (_e, area, keys) =>
    storageGet(area, keys)
  );
  ipcMain.handle("storage-set", (_e, area, items) => {
    storageSet(area, items);
  });
  ipcMain.handle("storage-remove", (_e, area, keys) => {
    storageRemove(area, keys);
  });
  ipcMain.handle("storage-clear", (_e, area) => {
    storageClear(area);
  });

  // chrome.runtime.sendMessage: deliver to every other window.
  ipcMain.handle("runtime-send-message", (event, message) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.webContents !== event.sender) {
        win.webContents.send("authenticator:runtime-message", message);
      }
    }
  });

  ipcMain.handle("tabs-create", (_e, props) => {
    const url = (props && props.url) || "";
    if (/^https?:\/\//.test(url) && !url.startsWith(serverBase)) {
      shell.openExternal(url);
      return { id: -1, url, active: true, windowId: 1 };
    }
    const win = createWindow(url, { width: 400, height: 660 });
    return { id: Date.now(), url, active: true, windowId: 1 };
  });

  ipcMain.handle("windows-create", (_e, props) => {
    const url = (props && props.url) || `${serverBase}/view/popup.html`;
    createWindow(url, {
      width: (props && props.width) || 400,
      height: (props && props.height) || 660,
    });
    return { id: Date.now(), focused: true };
  });

  ipcMain.handle("windows-update", (event, _windowId, updateInfo) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && updateInfo) {
      const bounds = win.getBounds();
      win.setBounds({
        width: updateInfo.width || bounds.width,
        height: updateInfo.height || bounds.height,
      });
    }
    return { id: 1, focused: true };
  });

  ipcMain.handle("alarms-create", (_e, name, alarmInfo) => {
    if (alarmTimers.has(name)) {
      clearTimeout(alarmTimers.get(name));
      alarmTimers.delete(name);
    }
    const delayMs = Math.max(
      0,
      Math.round(((alarmInfo && alarmInfo.delayInMinutes) || 0) * 60000)
    );
    const periodMs =
      alarmInfo && alarmInfo.periodInMinutes
        ? Math.round(alarmInfo.periodInMinutes * 60000)
        : 0;
    const schedule = () => {
      const t = setTimeout(() => {
        if (periodMs > 0) {
          schedule();
        } else {
          alarmTimers.delete(name);
        }
        fireAlarm(name);
      }, delayMs);
      alarmTimers.set(name, t);
    };
    schedule();
  });

  ipcMain.handle("alarms-clear", (_e, name) => {
    if (name && alarmTimers.has(name)) {
      clearTimeout(alarmTimers.get(name));
      alarmTimers.delete(name);
      return true;
    }
    return false;
  });

  ipcMain.handle("alarms-clear-all", () => {
    for (const t of alarmTimers.values()) {
      clearTimeout(t);
    }
    alarmTimers.clear();
    return true;
  });

  /* -------------------------------------------------------------- */
  /* Screen QR scan (desktop-only feature)                           */
  /*                                                                 */
  /* The popup asks for a scan; main captures the primary display    */
  /* FIRST (so the overlay never appears in the screenshot), then    */
  /* opens a fullscreen overlay (scan-overlay.html) where the user   */
  /* drags a rectangle around the QR code. The overlay reports the   */
  /* selection in DIP coordinates; the crop uses the display scale    */
  /* factor so HiDPI displays come out right. Only one scan runs     */
  /* at a time; a second request while one is open is cancelled.     */
  /* -------------------------------------------------------------- */
  let pendingScan = null; // { resolve, overlay, screenshot, scaleFactor }

  function finishScan(result) {
    if (!pendingScan) {
      return;
    }
    const { resolve, overlay } = pendingScan;
    pendingScan = null;
    if (overlay && !overlay.isDestroyed()) {
      overlay.close();
    }
    resolve(result);
  }

  ipcMain.handle("desktop-scan-qr", async () => {
    if (pendingScan) {
      return { cancelled: true };
    }
    const display = screen.getPrimaryDisplay();
    const { bounds, scaleFactor } = display;
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.round(bounds.width * scaleFactor),
        height: Math.round(bounds.height * scaleFactor),
      },
    });
    const source =
      sources.find((s) => s.display_id === String(display.id)) || sources[0];
    if (!source) {
      return { cancelled: true };
    }
    const screenshot = source.thumbnail;

    const overlay = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: true,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    overlay.loadFile(path.join(__dirname, "scan-overlay.html"));
    overlay.once("closed", () => {
      // Closed some other way (e.g. Alt+F4) — treat as cancel.
      if (pendingScan && pendingScan.overlay === overlay) {
        finishScan({ cancelled: true });
      }
    });

    return new Promise((resolve) => {
      pendingScan = { resolve, overlay, screenshot, scaleFactor };
    });
  });

  ipcMain.handle("scan-overlay-done", (_e, rect) => {
    if (!pendingScan) {
      return;
    }
    const { screenshot, scaleFactor } = pendingScan;
    const size = screenshot.getSize();
    const x = Math.max(0, Math.round(rect.x * scaleFactor));
    const y = Math.max(0, Math.round(rect.y * scaleFactor));
    const width = Math.min(
      size.width - x,
      Math.round(rect.width * scaleFactor)
    );
    const height = Math.min(
      size.height - y,
      Math.round(rect.height * scaleFactor)
    );
    if (width < 10 || height < 10) {
      // Accidental tiny click — cancel instead of returning a sliver.
      finishScan({ cancelled: true });
      return;
    }
    const cropped = screenshot.crop({ x, y, width, height });
    finishScan({ cancelled: false, dataUrl: cropped.toDataURL() });
  });

  ipcMain.handle("scan-overlay-cancel", () => {
    finishScan({ cancelled: true });
  });
}

/* ------------------------------------------------------------------ */
/* App lifecycle                                                       */
/* ------------------------------------------------------------------ */
app.whenReady().then(async () => {
  loadStore();
  loadDesktopSettings();
  setupIpc();
  setupDownloads();
  setupWebRequest();
  await startServer();

  // Hidden window running the extension's real background script.
  backgroundWindow = createWindow(`${serverBase}/background.html`, {
    width: 10,
    height: 10,
    show: false,
  });

  // Main popup window (the extension's real popup UI).
  mainWindow = createWindow(`${serverBase}/view/popup.html`, {
    width: 400,
    height: 660,
  });
  mainWindow.setIcon(path.join(EXT_DIR, "images", "icon128.png"));

  // Debug helper (env-gated, off in normal use): capture the main window
  // to a PNG after a delay, for smoke-testing the UI headlessly.
  if (process.env.AUTHENTICATOR_DEBUG_SHOT) {
    const shotPath = process.env.AUTHENTICATOR_DEBUG_SHOT;
    const delayMs = Number(
      process.env.AUTHENTICATOR_DEBUG_SHOT_DELAY || 4000
    );
    setTimeout(async () => {
      try {
        const image = await mainWindow.webContents.capturePage();
        fs.writeFileSync(shotPath, image.toPNG());
        console.log("[debug] screenshot saved to", shotPath);
      } catch (e) {
        console.error("[debug] screenshot failed:", e);
      }
    }, delayMs);
  }
});

app.on("window-all-closed", () => {
  // The hidden background window must not keep the app alive.
  app.quit();
});

app.on("before-quit", () => {
  try {
    fs.mkdirSync(USER_DATA, { recursive: true });
    fs.writeFileSync(STORAGE_FILE, JSON.stringify(store));
  } catch (e) {
    /* ignore */
  }
  if (server) {
    server.close();
  }
});
