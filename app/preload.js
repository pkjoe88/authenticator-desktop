/**
 * Preload script: provides the `chrome.*` API surface the Authenticator
 * extension UI expects, backed by the Electron main process.
 *
 * Implemented for real:
 *  - chrome.storage.local / .sync  -> JSON file in the app user-data dir
 *    (two separate areas, like the browser; "sync" simply does not sync)
 *  - chrome.storage.session        -> in-memory, shared across windows
 *  - chrome.storage.managed        -> always empty (no managed policies)
 *  - chrome.runtime.sendMessage / onMessage -> routed through main between
 *    the popup window and the hidden background window
 *  - chrome.runtime.getURL / getManifest / id
 *  - chrome.i18n.getMessage       -> _locales/<locale>/messages.json
 *  - chrome.alarms                -> timers in main (autolock support)
 *  - chrome.windows.create / update / getCurrent
 *  - chrome.tabs.create (extension pages open as windows, web links
 *    open in the system browser), .query (no tabs -> []),
 *    .sendMessage / .captureVisibleTab (no-op)
 *  - chrome.permissions           -> everything reported as granted
 *    (desktop has no extension permission prompts)
 *  - chrome.scripting / .contextMenus / .commands -> safe no-ops
 *  - chrome.identity              -> OAuth stubs (cloud backup cannot
 *    work: the public source ships empty OAuth client IDs)
 *
 * Dropped on purpose (see README.md): capture QR from a browser tab,
 * autofill into web pages, Google Drive / Dropbox / OneDrive backup.
 */
"use strict";

const { ipcRenderer } = require("electron");
const fs = require("fs");
const path = require("path");

const EXT_DIR = path.join(__dirname, "ext");

function getServerBase() {
  if (process.env.AUTHENTICATOR_EXT_BASE) {
    return process.env.AUTHENTICATOR_EXT_BASE;
  }
  try {
    return ipcRenderer.sendSync("get-server-base");
  } catch (e) {
    return "";
  }
}
const SERVER_BASE = getServerBase();

/* ------------------------------------------------------------------ */
/* i18n                                                                */
/* ------------------------------------------------------------------ */
let locale = "en";
try {
  locale = ipcRenderer.sendSync("get-locale") || "en";
} catch (e) {
  /* ignore */
}

function readMessages(cand) {
  const p = path.join(EXT_DIR, "_locales", cand, "messages.json");
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    }
  } catch (e) {
    /* fall through */
  }
  return null;
}

/* Electron reports locales like "zh-TW" / "pt-BR", but the extension's
 * folders use underscores ("zh_TW" / "pt_BR") — normalize, then fall back
 * through script/region variants to the base language. */
function localeCandidates(loc) {
  const raw = String(loc || "en");
  const underscored = raw.replace(/-/g, "_");
  const parts = raw.split("-");
  const base = parts[0].toLowerCase();
  const candidates = [underscored];
  if (base === "zh") {
    // zh-Hant / zh-HK / zh-MO / zh-TW -> Traditional; the rest Simplified.
    if (/hant|hk|mo|tw/i.test(raw)) {
      candidates.push("zh_TW");
    } else {
      candidates.push("zh_CN");
    }
  }
  if (base === "nb" || base === "nn") {
    candidates.push("no");
  }
  candidates.push(base, "en");
  return [...new Set(candidates)];
}

function loadMessages(loc) {
  // English underneath, chosen language on top: keys a translation has
  // not caught up with yet (e.g. desktop-only strings) show in English
  // instead of blank.
  const english = readMessages("en") || {};
  for (const cand of localeCandidates(loc)) {
    const found = readMessages(cand);
    if (found) {
      return { messages: { ...english, ...found }, resolved: cand };
    }
  }
  return { messages: english, resolved: "en" };
}
const loaded = loadMessages(locale);
const messages = loaded.messages;
const resolvedLocale = loaded.resolved;

function getMessage(key, substitutions) {
  const entry = messages[key];
  if (!entry || typeof entry.message !== "string") {
    return "";
  }
  let text = entry.message;
  const subs =
    substitutions === undefined
      ? []
      : Array.isArray(substitutions)
        ? substitutions
        : [substitutions];
  if (entry.placeholders) {
    for (const name of Object.keys(entry.placeholders)) {
      const content = entry.placeholders[name].content || "";
      text = text.split("$" + name + "$").join(content);
    }
  }
  text = text.replace(/\$(\d)/g, (_m, n) => {
    const idx = parseInt(n, 10) - 1;
    return idx >= 0 && idx < subs.length ? String(subs[idx]) : "";
  });
  return text;
}

/* ------------------------------------------------------------------ */
/* Small helpers: callback-or-promise dual style (MV3 chrome APIs)     */
/* ------------------------------------------------------------------ */
function dual(promise, callback) {
  if (typeof callback === "function") {
    promise.then(
      (v) => callback(v),
      () => callback(undefined)
    );
    return undefined;
  }
  return promise;
}

function splitArgs(a, b) {
  // (keys, callback) / (callback) / (keys) / ()
  if (typeof a === "function") {
    return [undefined, a];
  }
  return [a, b];
}

/* ------------------------------------------------------------------ */
/* chrome.storage                                                      */
/* ------------------------------------------------------------------ */
function storageArea(area) {
  return {
    get: (keys, callback) => {
      const [k, cb] = splitArgs(keys, callback);
      return dual(ipcRenderer.invoke("storage-get", area, k ?? null), cb);
    },
    set: (items, callback) => {
      return dual(ipcRenderer.invoke("storage-set", area, items), callback);
    },
    remove: (keys, callback) => {
      return dual(ipcRenderer.invoke("storage-remove", area, keys), callback);
    },
    clear: (callback) => {
      return dual(ipcRenderer.invoke("storage-clear", area), callback);
    },
    getBytesInUse: (keys, callback) => {
      const [, cb] = splitArgs(keys, callback);
      return dual(Promise.resolve(0), cb);
    },
  };
}

const storage = {
  local: storageArea("local"),
  sync: storageArea("sync"),
  session: storageArea("session"),
  managed: {
    get: (keys, callback) => {
      const [, cb] = splitArgs(keys, callback);
      return dual(Promise.resolve({}), cb);
    },
  },
  onChanged: {
    addListener: () => {},
    removeListener: () => {},
    hasListener: () => false,
  },
};

/* ------------------------------------------------------------------ */
/* chrome.runtime                                                      */
/* ------------------------------------------------------------------ */
let manifest = { version: "8.0.2", name: "Authenticator" };
try {
  manifest = JSON.parse(
    fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8")
  );
} catch (e) {
  /* keep fallback */
}

const runtimeListeners = [];
ipcRenderer.on("authenticator:runtime-message", (_event, message) => {
  for (const fn of runtimeListeners) {
    try {
      fn(message, { id: "authenticator-desktop" }, () => {});
    } catch (e) {
      console.error(e);
    }
  }
});

const runtime = {
  id: "authenticator-desktop",
  lastError: undefined,
  getURL: (p) => SERVER_BASE + "/" + String(p || "").replace(/^\/+/, ""),
  getManifest: () => manifest,
  onMessage: {
    addListener: (fn) => {
      runtimeListeners.push(fn);
    },
    removeListener: (fn) => {
      const i = runtimeListeners.indexOf(fn);
      if (i >= 0) {
        runtimeListeners.splice(i, 1);
      }
    },
    hasListener: (fn) => runtimeListeners.indexOf(fn) >= 0,
  },
  sendMessage: (message, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = undefined;
    }
    const p = ipcRenderer
      .invoke("runtime-send-message", message)
      .then(() => undefined);
    return dual(p, callback);
  },
  onInstalled: { addListener: () => {} },
  onStartup: { addListener: () => {} },
  getPlatformInfo: (callback) => {
    const info = { os: "win", arch: "x86-64", nacl_arch: "x86-64" };
    return dual(Promise.resolve(info), callback);
  },
};

/* ------------------------------------------------------------------ */
/* chrome.alarms                                                       */
/* ------------------------------------------------------------------ */
const alarmListeners = [];
ipcRenderer.on("authenticator:alarm", (_event, name) => {
  const alarm = { name, scheduledTime: Date.now() };
  for (const fn of alarmListeners) {
    try {
      fn(alarm);
    } catch (e) {
      console.error(e);
    }
  }
});

const alarms = {
  create: (name, alarmInfo, callback) => {
    return dual(
      ipcRenderer.invoke("alarms-create", name, alarmInfo || {}),
      callback
    );
  },
  clear: (name, callback) => {
    const p = ipcRenderer.invoke("alarms-clear", name);
    return dual(p, callback);
  },
  clearAll: (callback) => {
    return dual(ipcRenderer.invoke("alarms-clear-all"), callback);
  },
  get: (name, callback) => {
    return dual(Promise.resolve(undefined), callback);
  },
  getAll: (callback) => {
    return dual(Promise.resolve([]), callback);
  },
  onAlarm: {
    addListener: (fn) => {
      alarmListeners.push(fn);
    },
    removeListener: (fn) => {
      const i = alarmListeners.indexOf(fn);
      if (i >= 0) {
        alarmListeners.splice(i, 1);
      }
    },
    hasListener: (fn) => alarmListeners.indexOf(fn) >= 0,
  },
};

/* ------------------------------------------------------------------ */
/* chrome.windows / chrome.tabs                                        */
/* ------------------------------------------------------------------ */
const windows = {
  WINDOW_ID_NONE: -1,
  WINDOW_ID_CURRENT: -2,
  create: (createProperties, callback) => {
    const p = ipcRenderer.invoke("windows-create", createProperties || {});
    return dual(p, callback);
  },
  update: (windowId, updateInfo, callback) => {
    const p = ipcRenderer.invoke("windows-update", windowId, updateInfo || {});
    return dual(p, callback);
  },
  getCurrent: (options, callback) => {
    if (typeof options === "function") {
      callback = options;
    }
    const p = Promise.resolve({
      id: 1,
      focused: true,
      type: "normal",
      state: "normal",
      alwaysOnTop: false,
      incognito: false,
    });
    return dual(p, callback);
  },
  getAll: (options, callback) => {
    if (typeof options === "function") {
      callback = options;
    }
    return dual(Promise.resolve([]), callback);
  },
  remove: (windowId, callback) => {
    return dual(Promise.resolve(), callback);
  },
};

const tabs = {
  create: (createProperties, callback) => {
    const p = ipcRenderer.invoke("tabs-create", createProperties || {});
    return dual(p, callback);
  },
  query: (queryInfo, callback) => {
    // No browser tabs on desktop.
    return dual(Promise.resolve([]), callback);
  },
  sendMessage: (tabId, message, options, callback) => {
    if (typeof options === "function") {
      callback = options;
    }
    return dual(Promise.resolve(undefined), callback);
  },
  captureVisibleTab: (windowId, options, callback) => {
    if (typeof windowId === "function") {
      callback = windowId;
    } else if (typeof options === "function") {
      callback = options;
    }
    return dual(Promise.resolve(""), callback);
  },
  getCurrent: (callback) => {
    return dual(Promise.resolve(undefined), callback);
  },
  update: (tabId, updateProperties, callback) => {
    return dual(Promise.resolve(undefined), callback);
  },
};

/* ------------------------------------------------------------------ */
/* chrome.permissions / scripting / contextMenus / commands / identity */
/* ------------------------------------------------------------------ */
const permissions = {
  contains: (perms, callback) => {
    return dual(Promise.resolve(true), callback);
  },
  request: (perms, callback) => {
    return dual(Promise.resolve(true), callback);
  },
  remove: (perms, callback) => {
    return dual(Promise.resolve(true), callback);
  },
  getAll: (callback) => {
    return dual(
      Promise.resolve({
        permissions: [
          "storage",
          "alarms",
          "identity",
          "activeTab",
          "scripting",
          "contextMenus",
          "clipboardWrite",
        ],
        origins: ["https://www.google.com/"],
      }),
      callback
    );
  },
  onAdded: { addListener: () => {} },
  onRemoved: { addListener: () => {} },
};

const scripting = {
  executeScript: () => Promise.resolve([]),
  insertCSS: () => Promise.resolve(),
  removeCSS: () => Promise.resolve(),
};

const contextMenus = {
  create: () => "otpContextMenu",
  update: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  removeAll: (callback) => {
    return dual(Promise.resolve(), callback);
  },
  onClicked: { addListener: () => {} },
};

const commands = {
  onCommand: { addListener: () => {} },
  getAll: (callback) => dual(Promise.resolve([]), callback),
};

const identity = {
  getAuthToken: (details, callback) => {
    if (typeof details === "function") {
      callback = details;
    }
    // No OAuth on desktop (public source ships empty client IDs).
    return dual(Promise.resolve(undefined), callback);
  },
  removeCachedAuthToken: (details, callback) => {
    return dual(Promise.resolve(), callback);
  },
  launchWebAuthFlow: (details, callback) => {
    return dual(Promise.resolve(undefined), callback);
  },
  getRedirectURL: (path) =>
    "https://authenticator-desktop.invalid/" + (path || ""),
  onSignInChanged: { addListener: () => {} },
};

const i18n = {
  getMessage: (key, substitutions) => getMessage(key, substitutions),
  getUILanguage: () => resolvedLocale.replace(/_/g, "-"),
  getAcceptLanguages: (callback) => {
    return dual(Promise.resolve([resolvedLocale.replace(/_/g, "-")]), callback);
  },
  detectLanguage: (text, callback) => {
    const p = Promise.resolve({ isReliable: false, languages: [] });
    return dual(p, callback);
  },
};

/* ------------------------------------------------------------------ */
/* Expose as window.chrome                                             */
/*                                                                     */
/* Electron already defines an (empty) window.chrome, and             */
/* contextBridge refuses to bind on top of an existing property, so   */
/* the preload replaces it directly (contextIsolation is off — see    */
/* main.js). This runs before any page script, so the extension       */
/* bundle sees our shim as the global `chrome` object.                */
/* ------------------------------------------------------------------ */
// Flag the desktop build for the extension UI: a few browser-only
// controls (capture QR from a tab) hide themselves when this is set.
window.__AUTHENTICATOR_DESKTOP__ = true;

// Desktop-only API: screen QR scan. The popup calls scanQrFromScreen()
// (main process captures the screen and shows a drag-select overlay);
// the overlay page (scan-overlay.html) reports the selection/cancel back
// through overlayDone()/overlayCancel().
window.__AUTHENTICATOR_DESKTOP_API__ = {
  scanQrFromScreen: () => ipcRenderer.invoke("desktop-scan-qr"),
  overlayDone: (rect) => ipcRenderer.invoke("scan-overlay-done", rect),
  overlayCancel: () => ipcRenderer.invoke("scan-overlay-cancel"),
  // Manual UI language: "" follows the system locale, otherwise a
  // _locales folder name ("zh_TW", "ja", ...). Setting it reloads the
  // windows so the new language applies immediately.
  getLanguage: () => {
    try {
      return ipcRenderer.sendSync("get-language-preference") || "";
    } catch (e) {
      return "";
    }
  },
  setLanguage: (language) => ipcRenderer.invoke("set-language", language),
};

window.chrome = {
  storage,
  runtime,
  alarms,
  windows,
  tabs,
  permissions,
  scripting,
  contextMenus,
  commands,
  identity,
  i18n,
};
