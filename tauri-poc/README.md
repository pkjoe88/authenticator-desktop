# Authenticator Tauri 版

2026-12-19 阿達拍板全改 Tauri（Rust），取代 Electron 版。Windows 真機驗證
2026-12-23～25 在 devil-pc 完成：語言切換、關閉程序、偏好設定版面、
框選 QR、匯入備份皆通過；備份下載存檔對話框與 Google 校時顯示待最後確認。
Electron 版在驗收完成前保留當退路。

## 架構

- Rust 外殼（`src-tauri/src/main.rs`）＋ JS shim（`shim.js`，Tauri
  initialization_script 注入，提供 `chrome.*` 表面）
- 介面直接用 `../app/ext`（frontendDist），不複製
- Tauri 沒有同步 IPC：44 種語言字串編譯時嵌入 binary
  （`src-tauri/src/locales.rs`，約 800 KB），啟動時連同語言偏好注入頁面
- 語言切換：存 `desktop-settings.json` 後**重啟程序**（temp .bat 延遲
  啟動新程序）。在程序內重建視窗在 Windows 上不可靠（command 執行緒建窗
  靜默失敗、舊窗標記不清），已棄用
- 關閉主視窗即結束程序（`std::process::exit(0)`；儲存都是同步寫入，
  硬結束安全）。單例：`tauri-plugin-single-instance`，重複啟動聚焦既有視窗
- 資料目錄：`AUTHENTICATOR_DATA_DIR` 環境變數可覆寫，否則
  config_dir/Authenticator（Windows `%APPDATA%\Authenticator`、Linux
  `~/.config/Authenticator`，與 Electron 版相同，`storage.json` 格式相容）

## 功能移植

- 框選掃 QR：Rust xcap 先截主螢幕 → 全螢幕覆蓋視窗（`app/ext/overlay.html`）
  拖框 → 裁切 PNG dataUrl 回介面解碼。**覆蓋視窗在 Windows WebView2 上
  是不透明白色**（透明視窗不合成），所以覆蓋層顯示截圖本身當背景，
  使用者在凍結畫面上框選，座標與截圖完全對齊
- 備份匯出：shim 攔截 `a[download]` blob 連結 → Rust rfd 存檔對話框
  （`AUTH_TEST_SAVE_PATH` 可繞過對話框供測試）
- 匯入備份：按鈕是 `target="_blank"`，webview 不給開新視窗，shim 攔截
  改同視窗跳轉 `import.html`；匯入頁三種方式直向排列
- 匯入去重：`EntryStorage.import` 略過已存在的帳號（同 hash，或同
  發行者＋帳號＋密鑰），檔案／QR 圖片／文字三種匯入都適用
- Sync Clock：shim 以 Proxy 透傳 XHR、只攔截 google.com/generate_204，
  Rust ureq 發 HEAD 拿 Date header；必須用 `RootCerts::PlatformVerifier`
  （系統憑證庫），webpki roots 在代理 MITM 環境會 UnknownIssuer。
  介面載入語言檔也用 XHR（overrideMimeType），攔截層不能擋其他 XHR。
  完成訊息顯示偏差秒數
- 桌面版拿掉的瀏覽器專屬功能：自動填充、瀏覽器同步、智慧過濾、
  右鍵選單、彈出模式、Google Drive／OneDrive／Dropbox 雲端備份
  （本機使用，備份下載成檔案自己保管）
- 偏好設定 panel 撐滿視窗（shim 注入 CSS 覆寫上游 320×480 固定尺寸）

## 建置

前端（改 Vue/sass 後）：

```bash
cd ../authenticator-src
./node_modules/.bin/webpack --config webpack.prod.js
./node_modules/sass/sass.js sass:css
cp dist/*.js ../app/ext/dist/ && cp css/*.css ../app/ext/css/
```

Windows 版（cargo-xwin 交叉編譯，需要 `src-tauri/icons/icon.ico`，
llvm-rc 在 PATH）：

```bash
export PATH=/usr/lib/llvm-23/bin:$PATH
cd src-tauri && cargo xwin build --release --target x86_64-pc-windows-msvc
# 產物 target/x86_64-pc-windows-msvc/release/authenticator-tauri-poc.exe
# 約 18 MB，PE32+ GUI x86-64，WebView2Loader 靜態連結，不需附 DLL；
# 未簽章，SmartScreen 可能警告。部署位置 devil-pc D:\Rust_Prj\authenticator\
```

Linux 版：`cargo build --release`，需要 Tauri 系統依賴
（libwebkit2gtk-4.1-dev、libgtk-3-dev、libayatana-appindicator3-dev、
librsvg2-dev、libsoup-3.0-dev、libssl-dev）＋ xcap 依賴
（libpipewire-0.3-dev、libspa-0.2-dev、libegl1-mesa-dev、libgles2-mesa-dev、
libgbm-dev、libdrm-dev、libxcb1-dev、libxrandr-dev、libdbus-1-dev）。
VM 重建後都要重裝（apt 用當次 proxy 密碼＋自訂 sourcelist 只留
noble＋noble-updates 的 main/universe）。

自測模式 `AUTH_POC_TEST=1` 驅動真實 UI（語言切換、手動新增、框選掃 QR、
備份匯出、Sync Clock，phases A–E），2026-12-19 Linux Xvfb 全通過。
注意：自測是程式化結束，不走關窗路徑——關窗不結束程序的 bug 就是
這樣漏掉的，真機驗證不能省。

數字：Windows exe 約 18 MB（Electron zip 127 MB）。Linux 記憶體 PSS
Tauri 425 MB vs Electron 409 MB，Linux 上沒有比較省；Windows 用
WebView2（系統共用 runtime），不要拿 Linux 數字推論 Windows。
