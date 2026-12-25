# Authenticator 桌面版（Windows EXE）

把瀏覽器擴充 **Authenticator**（GitHub：Authenticator-Extension/Authenticator，MIT 授權，版本 8.0.2）做成 Windows 桌面程式。用的就是擴充本身的介面和算碼邏輯，不是重寫的新程式。

## 檔案

- `dist/Authenticator-8.0.2-win.zip` — Windows 免安裝版（解壓縮就有 `Authenticator.exe`）
- `dist/win-unpacked/Authenticator.exe` — 同上，解壓後的資料夾
- `dist/Authenticator-8.0.2.AppImage` — Linux 版（同一份程式，順便包的）
- `app/` — Electron 包裝程式的原始碼（`main.js`、`preload.js`）
- `app/ext/` — 擴充本身編譯好的檔案（popup 介面、TOTP 邏輯、背景程式）
- `authenticator-src/` — 擴充的原始碼（從 GitHub clone，僅改了兩處，見下方）

## Windows 安裝方式

1. 解壓縮 `Authenticator-8.0.2-win.zip` 到任意資料夾（例如 `C:\Authenticator`）。
2. 雙擊 `Authenticator.exe` 即可使用，不需安裝。
3. 因為沒有付費的程式碼簽章，Windows SmartScreen 可能會跳警告：點「其他資訊」→「仍要執行」。
4. 帳號資料存在本機 `%APPDATA%\Authenticator\storage.json`，不會上傳到任何地方。移除程式時把整個資料夾刪掉即可，資料也會一起刪掉。

## 怎麼把帳號搬過來

桌面版和瀏覽器擴充**不會同步**，是兩份獨立的資料。搬移方式（二選一）：

1. **匯出／匯入備份（建議）**：在瀏覽器擴充裡 Menu → Backup → 下載備份檔（`authenticator.json`），再在桌面版 Menu → Backup → Import 匯入。
2. **手動新增**：桌面版點 `+` → Manual Entry，貼上每個帳號的 secret key。

## 可以用的功能

- 帳號列表、每 30 秒更新的驗證碼和倒數
- 點一下帳號就複製驗證碼
- 新增帳號（貼 secret key）、編輯、刪除、釘選、拖曳排序
- **框選螢幕上的 QR 碼加入帳號**：點 `+` →「框選螢幕上的 QR 碼」，先把要設定 2FA 的網頁 QR 碼顯示在螢幕上，再拖曳框住它，解碼後帳號直接加入（和瀏覽器擴充的掃描一樣方便）。Esc 或按右鍵可以取消。
- 從圖片檔匯入 QR code（Import QR Images）、匯入 otpauth 連結、匯入備份檔
- 匯出備份（JSON / 加密備份）
- 設定密碼鎖定（SetPasswordPage，密碼用 Argon2 雜湊，和擴充一樣）
- 介面語言：設定 → 偏好設定 → 語言，可手動切換 44 種語言（上游擴充的翻譯，含繁體中文），或選「跟隨系統」；切換立即生效，選擇會記住（存在 `%APPDATA%\Authenticator\desktop-settings.json`）。某語言缺的字串會以英文顯示，不會空白
- 和瀏覽器擴充一樣的備份格式，兩邊可以互通

## 不能用／拿掉的功能

- **掃描瀏覽器分頁上的 QR code**：這是瀏覽器擴充的功能（從分頁畫面抓 QR code），桌面版沒有瀏覽器分頁，所以「Scan QR Code」按鈕和標題列的掃描圖示還是藏起來的。改用上面說的「框選螢幕上的 QR 碼」（直接框螢幕畫面）或「Import QR Images」從圖片檔匯入。
- **多螢幕框選（目前限制）**：框選只抓主螢幕。QR 碼在第二個螢幕上時，先把它移到主螢幕再框選。
- **Google Drive／Dropbox／OneDrive 備份**：公開原始碼裡沒有這些服務的 OAuth 金鑰（client ID 是空的），就算在瀏覽器擴充裡從原始碼編譯也一樣不能用，所以桌面版也沒有。請用本機備份檔。
- **自動填入網頁**：沒有瀏覽器分頁可以填。
- **Sync Clock with Google（對時）**：需要能直接連上 Google；一般家用網路沒問題。如果你的網路有特殊 proxy 可能會顯示「Failure.」，不影響算碼（電腦時鐘準就沒差）。

## 對原始碼的改動（相對上游）

只有四處，其餘 100% 是上游的程式碼：

1. `src/components/Popup/AddMethodPage.vue`、`src/components/Popup/MainHeader.vue`：偵測到桌面版時隱藏「掃描 QR code」按鈕（preload 會設定 `window.__AUTHENTICATOR_DESKTOP__ = true`）。
2. 桌面版新增手動切換語言：`PreferencesPage.vue` 多了一個桌面版專用語言選單（44 種＋跟隨系統，`_locales/en`、`_locales/zh_TW` 各加 `language`／`language_system` 兩條）；選擇存在 userData 的 `desktop-settings.json`，主進程 `set-language` IPC 驗證語言代碼後存檔並 reload 所有視窗立即生效。preload 的 i18n 同時修了 locale 正規化（Electron 的 `zh-TW` 要對到資料夾 `zh_TW`，`zh-HK`→繁中、`zh-Hans`→簡中、`nb/nn`→`no`）與缺字串英文 fallback。
3. 桌面版新增「框選螢幕上的 QR 碼」：`AddMethodPage.vue` 多了一個桌面版專用按鈕（`_locales/en`、`_locales/zh_TW` 各加一條 `add_qr_screen`）；`app/main.js` 用 `desktopCapturer` 先抓主螢幕畫面，再開全螢幕透明覆蓋視窗（`app/scan-overlay.html`）讓使用者拖曳框選，框選範圍乘以螢幕縮放倍率（HiDPI）後裁切，解碼走擴充原本的 QR 解碼（`qrcode-reader`，失敗改 `jsQR`）和匯入流程（`getEntryDataFromOTPAuthPerLine` → `EntryStorage.import`），和 Import QR Images 同一條路；`app/preload.js` 用 `window.__AUTHENTICATOR_DESKTOP_API__` 把主進程的掃描功能接給介面。
4. 其餘全部是包裝層（`app/main.js`、`app/preload.js`）：用 Electron 跑擴充的介面，並模擬擴充需要的 `chrome.*` API（`chrome.storage` 存成本機 JSON 檔、`chrome.runtime` 訊息、`chrome.alarms`、`chrome.i18n` 等）。背景程式（`dist/background.js`）是擴充原生的，一樣在跑。

## 測試情形（2026-11-21，在 Linux 上）

- 程式可以啟動，顯示擴充原本的介面；Menu、Add Account 頁面都正常開啟。
- 用測試帳號（secret `JBSWY3DPEHPK3PXP`，非真實帳號）驗證算碼正確：兩個不同時段的截圖，畫面上的 6 位數碼和獨立的 Python TOTP 計算完全一致。
- 「Scan QR Code」按鈕和標題列掃描圖示已確認隱藏。
- 「Sync Clock with Google」在這台測試機上因網路 proxy 連不上 Google 而顯示 Failure（屬環境問題，一般家用網路應可正常使用）。

### 框選螢幕 QR 功能測試（2026-11-21，第二版）

- 完整流程實測通過：測試 QR 碼（otpauth 連結，測試 secret 而已）顯示在螢幕上 → 點「Scan QR Code from Screen」→ 拖曳框住 QR 碼 → 帳號直接加入列表，顯示的 6 位數碼和獨立的 TOTP 計算完全一致（兩次完整執行都通過）。
- Esc 取消實測通過：按 Esc 後覆蓋視窗關掉，不會多出帳號。
- 回歸測試：Menu、Manual Entry、Import QR Images 都正常；分頁掃描按鈕在桌面版仍保持隱藏。
- 注意：測試機的螢幕縮放倍率是 1（Xvfb 的 `-dpi 192` 沒有讓 Chromium 報出倍率 2），HiDPI 下裁切範圍乘以倍率的寫法只經過程式碼檢查（寫法和擴充原本 `content.ts` 的 `devicePixelRatio` 處理同一個原理），沒有在倍率 2 的真實螢幕上跑過。Windows 上若是 HiDPI 螢幕，第一次框選後請確認帳號有正確加入。

## 開發者：重新打包

```bash
cd authenticator-src && npm ci && ./node_modules/.bin/webpack --config webpack.prod.js && ./node_modules/sass/sass.js sass:css
# 依 scripts/build.sh 的 postCompile 組裝 chrome/，再複製到 app/ext/（去掉 .map，補上 background.html）
cd ../app && npm ci
npm run dist        # Windows + Linux
npm run dist:win    # 只有 Windows
npm run dist:linux  # 只有 Linux
```

輸出在 `dist/`。Windows 版是免安裝 zip（未簽章）；若要做成安裝程式（NSIS），打包的機器需要安裝 Wine，見 electron-builder 文件。

測試用 `cdp-test.js`（基本介面）、`cdp-scan-test.js`（框選掃描端到端，含 TOTP 比對、Esc 取消、回歸檢查）和 `cdp-language-test.js`（語言切換：系統→日文→繁中、重啟保留、切回跟隨系統、無效代碼拒絕），驅動腳本是 `run-scan-test.sh` 與 `run-language-test.sh`（起 Xvfb、開程式、跑測試、清場）。
