<template>
  <div>
    <a-select-input
      :label="i18n.theme"
      v-model="theme"
      style="margin-left: 10px"
    >
      <option value="normal">{{ i18n.theme_light }}</option>
      <option value="dark">{{ i18n.theme_dark }}</option>
      <option value="simple">{{ i18n.theme_simple }}</option>
      <option value="compact">{{ i18n.theme_compact }}</option>
      <option value="accessibility">{{ i18n.theme_high_contrast }}</option>
      <option value="flat">{{ i18n.theme_flat }}</option>
    </a-select-input>
    <a-select-input
      :label="i18n.scale"
      v-model="zoom"
      style="margin-left: 10px"
    >
      <option value="125">125%</option>
      <option value="100">100%</option>
      <option value="90">90%</option>
      <option value="80">80%</option>
      <option value="67">67%</option>
      <option value="57">57%</option>
      <option value="50">50%</option>
      <option value="40">40%</option>
      <option value="33">33%</option>
      <option value="25">25%</option>
      <option value="20">20%</option>
    </a-select-input>
    <a-select-input
      v-if="isDesktop"
      :label="i18n.language"
      v-model="language"
      style="margin-left: 10px"
      @change="changeLanguage()"
    >
      <option value="">{{ i18n.language_system }}</option>
      <option value="ar">العربية</option>
      <option value="bg">български</option>
      <option value="bn">বাংলা</option>
      <option value="ca">català</option>
      <option value="cs">čeština</option>
      <option value="da">dansk</option>
      <option value="de">Deutsch</option>
      <option value="el">Ελληνικά</option>
      <option value="en">English</option>
      <option value="es">español</option>
      <option value="et">eesti</option>
      <option value="fa">فارسی</option>
      <option value="fi">suomi</option>
      <option value="fr">français</option>
      <option value="fy">Frysk</option>
      <option value="he">עברית</option>
      <option value="hi">हिन्दी</option>
      <option value="hr">hrvatski</option>
      <option value="hu">magyar</option>
      <option value="hy">հայերեն</option>
      <option value="id">Indonesia</option>
      <option value="it">italiano</option>
      <option value="ja">日本語</option>
      <option value="ka">ქართული</option>
      <option value="kaa">Kara-Kalpak</option>
      <option value="ko">한국어</option>
      <option value="lt">lietuvių</option>
      <option value="lv">latviešu</option>
      <option value="nl">Nederlands</option>
      <option value="no">norsk</option>
      <option value="pl">polski</option>
      <option value="pt">português</option>
      <option value="pt_BR">português (Brasil)</option>
      <option value="ro">română</option>
      <option value="ru">русский</option>
      <option value="sq">shqip</option>
      <option value="sr">српски</option>
      <option value="sv">svenska</option>
      <option value="th">ไทย</option>
      <option value="tr">Türkçe</option>
      <option value="uk">українська</option>
      <option value="vi">Tiếng Việt</option>
      <option value="zh_CN">简体中文</option>
      <option value="zh_TW">繁體中文</option>
    </a-select-input>
    <!-- Desktop build: autofill / browser sync / smart filter /
         context menu are browser-extension features with no
         desktop effect, removed from the UI. -->
    <div class="control-group" v-show="!!defaultEncryption">
      <label class="combo-label">{{ i18n.autolock }}</label>
      <input
        class="input"
        type="number"
        min="0"
        style="width: 70px; text-align: center"
        v-model="autolock"
        :disabled="Boolean(enforceAutolock)"
      />
      <span class="combo-label" style="margin-left: 0; margin-right: 20px">{{
        i18n.minutes
      }}</span>
    </div>
  </div>
</template>
<script lang="ts">
import Vue from "vue";
import { isFirefox, isSafari } from "../../browser";
import { UserSettings } from "../../models/settings";

export default Vue.extend({
  computed: {
    zoom: {
      get(): number {
        return this.$store.state.menu.zoom;
      },
      set(zoom: number) {
        this.$store.commit("menu/setZoom", zoom);
      },
    },
    useAutofill: {
      get(): boolean {
        return this.$store.state.menu.useAutofill;
      },
      set(useAutofill: boolean) {
        this.$store.commit("menu/setAutofill", useAutofill);
      },
    },
    smartFilter: {
      get(): boolean {
        return this.$store.state.menu.smartFilter;
      },
      set(smartFilter: boolean) {
        this.$store.commit("menu/setSmartFilter", smartFilter);
        this.$store.commit(
          "notification/alert",
          this.i18n.activate_auto_filter
        );
      },
    },
    enableContextMenu: {
      get(): boolean {
        return this.$store.state.menu.enableContextMenu;
      },
      set(enableContextMenu: boolean) {
        this.$store.commit("menu/setEnableContextMenu", enableContextMenu);
      },
    },
    theme: {
      get(): string {
        return this.$store.state.menu.theme;
      },
      set(theme: string) {
        this.$store.commit("menu/setTheme", theme);
      },
    },
    defaultEncryption(): string {
      return this.$store.state.accounts.defaultEncryption;
    },
    enforceAutolock() {
      return this.$store.state.menu.enforceAutolock;
    },
    autolock: {
      get(): number {
        if (this.$store.state.menu.enforceAutolock) {
          return this.$store.state.menu.enforceAutolock;
        } else {
          return this.$store.state.menu.autolock;
        }
      },
      set(autolock: number) {
        this.$store.commit("menu/setAutolock", autolock);
        chrome.runtime.sendMessage({ action: "resetAutolock" });
      },
    },
    storageArea() {
      return this.$store.state.menu.storageArea;
    },
    browserSync: {
      get(): boolean {
        return this.newStorageLocation === "sync";
      },
      set(value) {
        this.newStorageLocation = value ? "sync" : "local";
      },
    },
    isSupported: {
      get(): boolean {
        return !isFirefox && !isSafari;
      },
    },
  },
  data() {
    // Desktop build (Electron) only: manual UI language override.
    // "" follows the system locale; otherwise a _locales folder name.
    const desktopApi = ((window as unknown) as {
      __AUTHENTICATOR_DESKTOP_API__?: {
        getLanguage: () => string;
        setLanguage: (language: string) => Promise<boolean>;
      };
    }).__AUTHENTICATOR_DESKTOP_API__;
    return {
      newStorageLocation: "",
      isDesktop: Boolean(
        ((window as unknown) as {
          __AUTHENTICATOR_DESKTOP__?: boolean;
        }).__AUTHENTICATOR_DESKTOP__
      ),
      language: desktopApi ? desktopApi.getLanguage() : "",
    };
  },
  created() {
    UserSettings.updateItems().then(() => {
      this.newStorageLocation =
        this.$store.state.menu.storageArea ||
        UserSettings.items.storageLocation;
    });
  },
  methods: {
    // Desktop only: persist the language choice in the main process,
    // which reloads the windows so the new language applies at once.
    changeLanguage() {
      const desktopApi = ((window as unknown) as {
        __AUTHENTICATOR_DESKTOP_API__?: {
          setLanguage: (language: string) => Promise<boolean>;
        };
      }).__AUTHENTICATOR_DESKTOP_API__;
      if (desktopApi) {
        desktopApi.setLanguage(this.language);
      }
    },
    popOut() {
      let windowType;
      if (isFirefox) {
        windowType = "detached_panel";
      } else {
        windowType = "panel";
      }
      chrome.windows.create({
        url: chrome.runtime.getURL("view/popup.html?popup=true"),
        type: windowType as chrome.windows.createTypeEnum,
        height: window.innerHeight,
        width: window.innerWidth,
      });
    },
    migrateStorage() {
      this.$store.commit("currentView/changeView", "LoadingPage");
      this.$store
        .dispatch("accounts/migrateStorage", this.newStorageLocation)
        .then((m) => {
          this.$store.commit("notification/alert", this.i18n[m]);
          this.$store.commit("currentView/changeView", "PreferencesPage");
        }),
        (r: string) => {
          this.$store.commit("notification/alert", this.i18n.updateFailure + r);
          this.$store.commit("currentView/changeView", "PreferencesPage");
        };
    },
    requireContextMenuPermission() {
      chrome.permissions.request(
        {
          permissions: ["contextMenus"],
        },
        (granted) => {
          if (!granted) {
            this.enableContextMenu = false;
            return;
          }
          chrome.runtime.sendMessage({
            action: "updateContextMenu",
          });
        }
      );
    },
  },
});
</script>
