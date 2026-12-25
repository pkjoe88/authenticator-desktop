/* Tauri PoC shim: chrome.* API surface for the Authenticator extension UI.
 * Injected as a Tauri initialization_script, preceded by
 * window.__AUTH_POC__ = { messages, locale, languagePreference, manifest }
 * built in Rust (Tauri has no synchronous IPC, so i18n data is embedded).
 */
(function () {
  "use strict";
  var POC = window.__AUTH_POC__ || {};
  var messages = POC.messages || {};
  var locale = POC.locale || "en";

  function invoke(cmd, args) {
    return window.__TAURI_INTERNALS__.invoke(cmd, args || {});
  }
  if (POC.test) {
    window.addEventListener("error", function (e) {
      invoke("poc_log", { message: "JS-ERROR: " + e.message + " @ " + e.filename + ":" + e.lineno });
    });
    window.addEventListener("unhandledrejection", function (e) {
      invoke("poc_log", { message: "JS-REJECTION: " + (e.reason && (e.reason.stack || e.reason.message || e.reason)) });
    });
  }
  function dual(promise, callback) {
    if (typeof callback === "function") {
      promise.then(
        function (v) { callback(v); },
        function () { callback(undefined); }
      );
      return undefined;
    }
    return promise;
  }
  function splitArgs(a, b) {
    if (typeof a === "function") return [undefined, a];
    return [a, b];
  }

  /* i18n */
  function getMessage(key, substitutions) {
    var entry = messages[key];
    if (!entry || typeof entry.message !== "string") return "";
    var text = entry.message;
    var subs =
      substitutions === undefined
        ? []
        : Array.isArray(substitutions)
          ? substitutions
          : [substitutions];
    if (entry.placeholders) {
      Object.keys(entry.placeholders).forEach(function (name) {
        var content = entry.placeholders[name].content || "";
        text = text.split("$" + name + "$").join(content);
      });
    }
    return text.replace(/\$(\d)/g, function (_m, n) {
      var idx = parseInt(n, 10) - 1;
      return idx >= 0 && idx < subs.length ? String(subs[idx]) : "";
    });
  }
  var i18n = {
    getMessage: getMessage,
    getUILanguage: function () { return locale.replace(/_/g, "-"); },
    getAcceptLanguages: function (cb) {
      return dual(Promise.resolve([locale.replace(/_/g, "-")]), cb);
    },
    detectLanguage: function (_t, cb) {
      return dual(Promise.resolve({ isReliable: false, languages: [] }), cb);
    },
  };

  /* storage */
  function storageArea(area) {
    return {
      get: function (keys, callback) {
        var s = splitArgs(keys, callback);
        return dual(invoke("storage_get", { area: area, keys: s[0] ?? null }), s[1]);
      },
      set: function (items, callback) {
        return dual(invoke("storage_set", { area: area, items: items }), callback);
      },
      remove: function (keys, callback) {
        return dual(invoke("storage_remove", { area: area, keys: keys }), callback);
      },
      clear: function (callback) {
        return dual(invoke("storage_clear", { area: area }), callback);
      },
      getBytesInUse: function (keys, callback) {
        var s = splitArgs(keys, callback);
        return dual(Promise.resolve(0), s[1]);
      },
    };
  }
  var storage = {
    local: storageArea("local"),
    sync: storageArea("sync"),
    session: storageArea("session"),
    managed: {
      get: function (keys, callback) {
        var s = splitArgs(keys, callback);
        return dual(Promise.resolve({}), s[1]);
      },
    },
    onChanged: { addListener: function () {}, removeListener: function () {}, hasListener: function () { return false; } },
  };

  /* runtime + alarms: events arrive via Tauri event system */
  var runtimeListeners = [];
  var alarmListeners = [];
  function wireEvents() {
    if (!window.__TAURI__ || !window.__TAURI__.event) {
      setTimeout(wireEvents, 50);
      return;
    }
    window.__TAURI__.event.listen("authenticator:runtime-message", function (e) {
      runtimeListeners.slice().forEach(function (fn) {
        try { fn(e.payload, { id: "authenticator-desktop" }, function () {}); }
        catch (err) { console.error(err); }
      });
    });
    window.__TAURI__.event.listen("authenticator:alarm", function (e) {
      alarmListeners.slice().forEach(function (fn) {
        try { fn({ name: e.payload, scheduledTime: Date.now() }); }
        catch (err) { console.error(err); }
      });
    });
  }
  wireEvents();

  var runtime = {
    id: "authenticator-desktop",
    lastError: undefined,
    getURL: function (p) { return "/" + String(p || "").replace(/^\/+/, ""); },
    getManifest: function () { return POC.manifest || { version: "8.0.2", name: "Authenticator" }; },
    onMessage: {
      addListener: function (fn) { runtimeListeners.push(fn); },
      removeListener: function (fn) {
        var i = runtimeListeners.indexOf(fn);
        if (i >= 0) runtimeListeners.splice(i, 1);
      },
      hasListener: function (fn) { return runtimeListeners.indexOf(fn) >= 0; },
    },
    sendMessage: function (message, options, callback) {
      if (typeof options === "function") { callback = options; }
      return dual(invoke("runtime_send_message", { message: message }).then(function () { return undefined; }), callback);
    },
    onInstalled: { addListener: function () {} },
    onStartup: { addListener: function () {} },
    getPlatformInfo: function (callback) {
      return dual(Promise.resolve({ os: "win", arch: "x86-64", nacl_arch: "x86-64" }), callback);
    },
  };

  var alarms = {
    create: function (name, alarmInfo, callback) {
      return dual(invoke("alarms_create", { name: name, alarmInfo: alarmInfo || {} }), callback);
    },
    clear: function (name, callback) {
      return dual(invoke("alarms_clear", { name: name }), callback);
    },
    clearAll: function (callback) { return dual(invoke("alarms_clear_all"), callback); },
    get: function (_n, callback) { return dual(Promise.resolve(undefined), callback); },
    getAll: function (callback) { return dual(Promise.resolve([]), callback); },
    onAlarm: {
      addListener: function (fn) { alarmListeners.push(fn); },
      removeListener: function (fn) {
        var i = alarmListeners.indexOf(fn);
        if (i >= 0) alarmListeners.splice(i, 1);
      },
      hasListener: function (fn) { return alarmListeners.indexOf(fn) >= 0; },
    },
  };

  var windows = {
    WINDOW_ID_NONE: -1,
    WINDOW_ID_CURRENT: -2,
    create: function (props, callback) {
      return dual(invoke("windows_create", { props: props || {} }), callback);
    },
    update: function (_id, _info, callback) {
      return dual(Promise.resolve({ id: 1, focused: true }), callback);
    },
    getCurrent: function (options, callback) {
      if (typeof options === "function") callback = options;
      return dual(Promise.resolve({ id: 1, focused: true, type: "normal", state: "normal", alwaysOnTop: false, incognito: false }), callback);
    },
    getAll: function (options, callback) {
      if (typeof options === "function") callback = options;
      return dual(Promise.resolve([]), callback);
    },
    remove: function (_id, callback) { return dual(Promise.resolve(), callback); },
  };

  var tabs = {
    create: function (props, callback) {
      return dual(invoke("tabs_create", { props: props || {} }), callback);
    },
    query: function (_q, callback) { return dual(Promise.resolve([]), callback); },
    sendMessage: function (_id, _m, options, callback) {
      if (typeof options === "function") callback = options;
      return dual(Promise.resolve(undefined), callback);
    },
    captureVisibleTab: function (windowId, options, callback) {
      if (typeof windowId === "function") callback = windowId;
      else if (typeof options === "function") callback = options;
      return dual(Promise.resolve(""), callback);
    },
    getCurrent: function (callback) { return dual(Promise.resolve(undefined), callback); },
    update: function (_id, _p, callback) { return dual(Promise.resolve(undefined), callback); },
  };

  var permissions = {
    contains: function (_p, callback) { return dual(Promise.resolve(true), callback); },
    request: function (_p, callback) { return dual(Promise.resolve(true), callback); },
    remove: function (_p, callback) { return dual(Promise.resolve(true), callback); },
    getAll: function (callback) {
      return dual(Promise.resolve({
        permissions: ["storage", "alarms", "identity", "activeTab", "scripting", "contextMenus", "clipboardWrite"],
        origins: ["https://www.google.com/"],
      }), callback);
    },
    onAdded: { addListener: function () {} },
    onRemoved: { addListener: function () {} },
  };

  window.__AUTHENTICATOR_DESKTOP__ = true;
  window.__AUTHENTICATOR_DESKTOP_API__ = {
    scanQrFromScreen: function () { return invoke("scan_qr"); },
    getLanguage: function () { return POC.languagePreference || ""; },
    setLanguage: function (language) { return invoke("set_language", { language: language }); },
  };

  /* Backup export: the UI downloads via <a download href="blob:...">.
   * WebView2/WebKitGTK would silently drop or misplace that, so route
   * it to a Rust save-file dialog instead (same UX as Electron's
   * will-download handler). */
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a[download]") : null;
    if (!a || !a.href) return;
    e.preventDefault();
    var filename = a.getAttribute("download") || "authenticator.json";
    fetch(a.href)
      .then(function (r) { return r.text(); })
      .then(function (content) {
        return invoke("save_backup", { filename: filename, content: content });
      })
      .catch(function (err) { console.error(err); });
  }, true);

  /* target="_blank" links (e.g. import backup -> import.html):
   * the webview denies new windows, so navigate in place.
   * External http(s) links are left alone. */
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
    if (!a || a.hasAttribute("download")) return;
    var href = a.getAttribute("href") || "";
    if (/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    window.location.href = a.href;
  }, true);

  /* Sync Clock with Google: XHR HEAD to google.com/generate_204 is
   * blocked by CORS in a webview. Intercept just that request and let
   * Rust fetch the Date header (no CORS outside the browser). */
  var RealXHR = window.XMLHttpRequest;
  function SyncXHR() {
    var real = new RealXHR();
    var syncClock = false;
    var date = null;
    var done = false;
    return new Proxy(real, {
      get: function (target, prop) {
        if (syncClock && done && prop === "readyState") return 4;
        if (syncClock && done && prop === "status") return date ? 204 : 0;
        if (prop === "open") {
          return function (method, url) {
            syncClock =
              String(url).indexOf("https://www.google.com/generate_204") === 0;
            if (!syncClock) return target.open.apply(target, arguments);
          };
        }
        if (prop === "send") {
          return function () {
            if (!syncClock) return target.send.apply(target, arguments);
            invoke("sync_clock_date").then(
              function (d) {
                date = d; done = true;
                if (target.onreadystatechange) target.onreadystatechange();
              },
              function () {
                date = null; done = true;
                if (target.onreadystatechange) target.onreadystatechange();
              }
            );
          };
        }
        if (prop === "getResponseHeader") {
          return function (name) {
            if (syncClock) {
              return String(name).toLowerCase() === "date" ? date : null;
            }
            return target.getResponseHeader(name);
          };
        }
        var value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
      set: function (target, prop, value) {
        target[prop] = value;
        return true;
      },
    });
  }
  window.XMLHttpRequest = SyncXHR;

  window.chrome = {
    storage: storage,
    runtime: runtime,
    alarms: alarms,
    windows: windows,
    tabs: tabs,
    permissions: permissions,
    scripting: {
      executeScript: function () { return Promise.resolve([]); },
      insertCSS: function () { return Promise.resolve(); },
      removeCSS: function () { return Promise.resolve(); },
    },
    contextMenus: {
      create: function () { return "otpContextMenu"; },
      update: function () { return Promise.resolve(); },
      remove: function () { return Promise.resolve(); },
      removeAll: function (cb) { return dual(Promise.resolve(), cb); },
      onClicked: { addListener: function () {} },
    },
    commands: {
      onCommand: { addListener: function () {} },
      getAll: function (cb) { return dual(Promise.resolve([]), cb); },
    },
    identity: {
      getAuthToken: function (details, callback) {
        if (typeof details === "function") callback = details;
        return dual(Promise.resolve(undefined), callback);
      },
      removeCachedAuthToken: function (_d, callback) { return dual(Promise.resolve(), callback); },
      launchWebAuthFlow: function (_d, callback) { return dual(Promise.resolve(undefined), callback); },
      getRedirectURL: function (p) { return "https://authenticator-desktop.invalid/" + (p || ""); },
      onSignInChanged: { addListener: function () {} },
    },
    i18n: i18n,
  };
})();

/* Desktop layout override: upstream popup CSS hardcodes body
 * 320x480, menu 320x480 and the preferences panel (#info) 300x460
 * with a scrolling content area — browser-popup dimensions that
 * leave a white strip and a scrollbar in a desktop window.
 * Stretch everything to the window instead. */
(function () {
  var css =
    "body{width:100vw!important;height:100vh!important}" +
    "#codes{height:calc(100vh - 38px)!important}" +
    "#menu{width:100vw!important;height:100vh!important}" +
    "#menu #menuBody{height:calc(100vh - 38px)!important}" +
    "#info{width:calc(100vw - 20px)!important;height:calc(100vh - 20px)!important}" +
    "#info #infoContent{height:calc(100% - 40px)!important}";
  function inject() {
    var style = document.createElement("style");
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }
  if (document.head) inject();
  else document.addEventListener("DOMContentLoaded", inject);
})();
