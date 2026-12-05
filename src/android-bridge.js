import { invoke } from '@tauri-apps/api/core';
import { t } from './i18n.js';

const plugin = (command, args = {}) => {
  let timer;
  const timeoutMs = command === 'android_connect' ? 65000 : 10000;
  return Promise.race([
    invoke(`plugin:vpn|${command}`, args),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(t('bridge.androidTimeout'))), timeoutMs); })
  ]).finally(() => clearTimeout(timer));
};

/**
 * Android side of the bridge. It talks only to tauri-plugin-vpn: the service
 * receives a complete Xray config. The health-check inbound is a Unix-domain
 * socket in the app-private directory (mode 0600); the application opens no
 * TCP listener and has no control port or user-facing proxy.
 */
export const androidBridge = {
  isAndroid: true,

  async connect({ config, splitMode = 'off', includePackages = [], excludePackages = [], localNetwork = false, nodeLabel = '', country = '', autoMode = false }) {
    return plugin('android_connect', {
      payload: {
        configJson: JSON.stringify(config),
        splitMode,
        includePackages,
        excludePackages,
        localNetwork,
        nodeLabel,
        country,
        autoMode
      }
    });
  },

  async disconnect() {
    await plugin('android_disconnect');
    return { ok: true, native: true };
  },

  async status() {
    return plugin('status');
  },

  async listApps() {
    const result = await plugin('android_apps');
    return Array.isArray(result?.apps) ? result.apps : [];
  },

  async requestNotificationPermission() {
    return plugin('android_notification_permission');
  },

  async info() {
    return plugin('android_info');
  },

  async openNotificationSettings() {
    return plugin('android_open_notification_settings');
  },

  // Android has no system proxy and no user-facing HTTP/SOCKS listener.
  async loadSecureState() { return null; },
  // Phase 1 keeps the subscription list in localStorage; the last tunnel
  // bundle is encrypted by the service with Android Keystore. Phase 3 moves
  // the whole state to an Android Keystore-backed store.
  async saveSecureState() { return { ok: false, preview: true, android: true }; },
  async resetSecureState() { return { ok: true, android: true }; },
  async setAutostart() { return { ok: false, android: true }; },
  async autostartEnabled() { return false; },
  async setCloseToTray() { return { ok: false, android: true }; },
  async setTrayActive() { return { ok: false, android: true }; },
  async quitApp() { return { ok: false, android: true }; },

  async checkClientUpdate() { throw new Error(t('settings.clientUpdatePreview')); },
  async installClientUpdate() { throw new Error(t('settings.clientUpdatePreview')); },
  async watchClientUpdate() { return () => {}; },

  async openExternal(url) {
    window.open(url, '_blank', 'noopener');
    return { ok: true, android: true };
  },

  async watchTray() {},
  async watchProxyExit() { return () => {}; },
  async watchHealth() { return () => {}; },

  async fetchSubscription(url, protectDns = false) {
    const directScheme = /^(vless|vmess|trojan|ss|hysteria2):\/\//i;
    if (directScheme.test(url)) return { body: url, userinfo: null };
    const normalized = String(url || '').trim();
    if (!/^https?:\/\//i.test(normalized)) throw new Error(t('bridge.subscriptionUrl'));
    try {
      return await invoke('fetch_subscription_android', { url: normalized });
    } catch (error) {
      const message = String(error?.message || error || '');
      const match = message.match(/^subscription\.http:(\d+)$/);
      if (match) throw new Error(t('bridge.subscriptionHttp', { status: match[1] }));
      if (message.startsWith('subscription.')) throw new Error(t('bridge.subscriptionNetwork'));
      throw error;
    }
  },

  async pinCertificate() { throw new Error(t('bridge.previewCertificate')); },
  async resolveHost() { return null; },
  async dnsCheck() { return [await plugin('android_dns_check')]; },
  async pingNode() { return null; },
  async probeNodeLatency() { return null; },
  async lookupCountries() { return []; },
  async proxyLatency() {
    const status = await plugin('status');
    return status?.running && Number.isFinite(status.latencyMs) ? status.latencyMs : null;
  },
  // An external-IP probe would need a separate request path. Phase 1 uses the
  // service status instead; the UI must not claim an external IP.
  async probeInternet() { return null; },
  async readLogs() { return ''; },
  async proxyDiagnostics() { return ''; },
  async collectDiagnosticsFile() { return ''; },

  getCapabilities() {
    return { systemProxy: false, subscriptionImport: true, geofiles: false, native: true, android: true, vpn: true };
  }
};
