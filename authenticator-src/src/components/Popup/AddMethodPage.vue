<template>
  <div>
    <a-button v-if="!isDesktop" @click="beginCapture()">{{
      i18n.add_qr
    }}</a-button>
    <a-button v-if="isDesktop" @click="scanQrFromScreen()">{{
      i18n.add_qr_screen
    }}</a-button>
    <a-button @click="showInfo('AddAccountPage')">
      {{ i18n.add_secret }}
    </a-button>
    <a-button-link href="import.html?QrImport">{{
      i18n.import_qr_images
    }}</a-button-link>
    <a-button-link href="import.html?TextImport">{{
      i18n.import_otp_urls
    }}</a-button-link>
  </div>
</template>
<script lang="ts">
import Vue from "vue";
// @ts-ignore
import QRCode from "qrcode-reader";
import jsQR from "jsqr";
import { getCurrentTab, okToInjectContentScript } from "../../utils";
import { getEntryDataFromOTPAuthPerLine } from "../../import";
import { EntryStorage } from "../../models/storage";
export default Vue.extend({
  data() {
    return {
      // Desktop build (Electron): hide "Scan QR Code" — capturing a QR
      // code from a browser tab cannot work without a browser tab.
      // QR codes can still be imported from image files.
      isDesktop: Boolean(
        (
          window as unknown as {
            __AUTHENTICATOR_DESKTOP__?: boolean;
          }
        ).__AUTHENTICATOR_DESKTOP__
      ),
    };
  },
  methods: {
    showInfo(page: string) {
      if (this.$store.getters["accounts/currentlyEncrypted"]) {
        this.$store.commit("notification/alert", this.i18n.phrase_incorrect);
        return;
      }
      this.$store.commit("style/showInfo");
      this.$store.commit("currentView/changeView", page);
    },
    async beginCapture() {
      if (this.$store.getters["accounts/currentlyEncrypted"]) {
        this.$store.commit("notification/alert", this.i18n.phrase_incorrect);
        return;
      }

      // Insert content script
      const tab = await getCurrentTab();
      if (okToInjectContentScript(tab)) {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["/dist/content.js"],
        });
        await chrome.scripting.insertCSS({
          target: { tabId: tab.id },
          files: ["/css/content.css"],
        });

        chrome.runtime.sendMessage({ action: "updateContentTab", data: tab });
        chrome.tabs.sendMessage(tab.id, { action: "capture" }, (result) => {
          if (result !== "beginCapture") {
            this.$store.commit("notification/alert", this.i18n.capture_failed);
          } else {
            window.close();
          }
        });
      }
    },
    // Desktop only: capture a QR code from the screen. The main process
    // shows a fullscreen overlay, the user drags a rectangle around the
    // QR code, and the cropped screenshot comes back as a data URL.
    // The decoded otpauth URL goes through the same import path as
    // Import QR Images, so the new account shows up with live codes.
    async scanQrFromScreen() {
      if (this.$store.getters["accounts/currentlyEncrypted"]) {
        this.$store.commit("notification/alert", this.i18n.phrase_incorrect);
        return;
      }

      const desktopApi = (
        window as unknown as {
          __AUTHENTICATOR_DESKTOP_API__?: {
            scanQrFromScreen: () => Promise<
              { cancelled: true } | { cancelled: false; dataUrl: string }
            >;
          };
        }
      ).__AUTHENTICATOR_DESKTOP_API__;
      if (!desktopApi) {
        return;
      }

      let scanResult;
      try {
        scanResult = await desktopApi.scanQrFromScreen();
      } catch (e) {
        console.error(e);
        return;
      }
      if (scanResult.cancelled) {
        return;
      }

      const otpUrl = await getOtpUrlFromDataUrl(scanResult.dataUrl);
      if (otpUrl === null) {
        this.$store.commit("notification/alert", this.i18n.errorqr);
        return;
      }

      const result = await getEntryDataFromOTPAuthPerLine(otpUrl);
      const importData = result.exportData;
      if (!Object.keys(importData).length) {
        this.$store.commit("notification/alert", this.i18n.errorqr);
        return;
      }

      const defaultEncryptionKey =
        this.$store.state.accounts.defaultEncryption;
      const encryption =
        this.$store.state.accounts.encryption[defaultEncryptionKey];
      await EntryStorage.import(encryption, importData);
      await this.$store.dispatch("accounts/updateEntries");

      this.$store.commit("style/hideInfo");
      const codes = document.getElementById("codes");
      if (codes) {
        // wait vue apply changes to dom
        setTimeout(() => {
          codes.scrollTop = 0;
        }, 0);
      }
      return;
    },
  },
});

async function getOtpUrlFromDataUrl(dataUrl: string): Promise<string | null> {
  return new Promise((resolve) => {
    const qrReader = new QRCode();
    qrReader.callback = (error: string, text: { result: string }) => {
      if (error) {
        console.error(error);

        const image: HTMLImageElement = document.createElement("img");
        image.onload = () => {
          const canvas: HTMLCanvasElement = document.createElement("canvas");
          const ctx: CanvasRenderingContext2D = canvas.getContext(
            "2d"
          ) as CanvasRenderingContext2D;

          canvas.width = image.width;
          canvas.height = image.height;
          ctx.drawImage(image, 0, 0);

          const qrImageData = ctx.getImageData(
            0,
            0,
            canvas.width,
            canvas.height
          );
          const jsQrCode = jsQR(
            qrImageData.data,
            canvas.width,
            canvas.height
          );

          if (jsQrCode && jsQrCode.data) {
            if (
              jsQrCode.data.indexOf("otpauth://") !== 0 &&
              jsQrCode.data.indexOf("otpauth-migration://") !== 0
            ) {
              return resolve(null);
            }
            return resolve(jsQrCode.data);
          } else {
            return resolve(null);
          }
        };
        image.src = dataUrl;
      } else {
        if (
          text.result.indexOf("otpauth://") !== 0 &&
          text.result.indexOf("otpauth-migration://") !== 0
        ) {
          return resolve(null);
        }
        return resolve(text.result);
      }
    };
    qrReader.decode(dataUrl);
  });
}
</script>
