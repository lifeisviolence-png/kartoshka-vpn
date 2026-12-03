#!/usr/bin/env node
// Phase 1.6 end-to-end UI test.
//
// Drives the real Tauri WebView over the Chrome DevTools Protocol, imports a
// VLESS node through the visible "add" dialog, presses the real Connect button,
// waits for the tunnel, runs an HTTP request from the emulator through TUN to
// the host test server, then presses Disconnect. If a Tauri permission for
// android_connect/android_disconnect is missing, the invoke rejects, the UI
// never reaches the connected state and this script exits non-zero.
import puppeteer from 'puppeteer-core';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const ADB = process.env.ADB || 'adb';
const PKG = 'ru.kartoshka.vpn';
const NODE_LINK = process.env.KPV_UI_NODE_LINK || '';
const CLIENT = '/data/local/tmp/kpv-http-client.sh';
const HTTP_LOG = '/tmp/kpv-http-8081.log';
const DIRECT_LOG = '/tmp/kpv-http-8080.log';
const SHOT = process.env.KPV_UI_SCREENSHOT || '/tmp/kpv-ui-cdp.png';
const DEVTOOLS_PORT = 9222;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function adb(args, options = {}) {
  return execFileSync(ADB, args, {
    encoding: 'utf8',
    timeout: options.timeout || 60000,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
  });
}

function log(...args) {
  console.log('[ui-cdp]', ...args);
}

function appUid() {
  const packages = adb(['shell', 'pm', 'list', 'packages', '-U', PKG]);
  const match = packages.match(new RegExp(`package:${PKG.replaceAll('.', '\\.')}\\s+uid:(\\d+)`));
  if (match) return match[1];
  const dump = adb(['shell', 'dumpsys', 'package', PKG]);
  return dump.match(/userId=(\d+)/)?.[1] || '';
}

function assertNoTcpListeners(state) {
  const uid = appUid();
  if (!uid) throw new Error('cannot read app uid');
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const output = adb(['shell', 'cat', table]);
    const bad = output.split(/\r?\n/).filter((line) => {
      const fields = line.trim().split(/\s+/);
      return fields.length >= 8 && fields[3] === '0A' && fields[7] === uid;
    });
    if (bad.length) throw new Error(`TCP LISTEN socket in ${state}: ${bad[0]}`);
  }
  log(`no TCP LISTEN sockets (${state})`);
}

async function waitFor(check, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

function findDevtoolsPid() {
  const output = adb(['shell', 'cat', '/proc/net/unix']);
  const matches = [...output.matchAll(/webview_devtools_remote[_-]?(\d+)/g)];
  if (!matches.length) return null;
  return matches[matches.length - 1][1];
}

async function waitForDevtools() {
  return waitFor(async () => {
    const pid = findDevtoolsPid();
    if (!pid) return null;
    adb(['forward', `tcp:${DEVTOOLS_PORT}`, `localabstract:webview_devtools_remote_${pid}`]);
    try {
      const response = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/version`);
      if (!response.ok) return null;
      const version = await response.json();
      log('devtools', version.Browser || 'connected');
      return pid;
    } catch {
      return null;
    }
  }, 60000, 'WebView devtools socket');
}

async function visibleClick(page, selector) {
  const clicked = await page.evaluate((needle) => {
    const elements = [...document.querySelectorAll(needle)];
    const element = elements.find((item) => item.offsetParent !== null && !item.disabled);
    if (!element) return false;
    element.click();
    return true;
  }, selector);
  if (!clicked) throw new Error(`visible element not found: ${selector}`);
}

async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText || '');
}

async function failWithPage(page, message) {
  try {
    const text = await bodyText(page);
    console.error('[ui-cdp] page text tail:\n' + text.slice(-4000));
    await page.screenshot({ path: SHOT, fullPage: false });
    console.error(`[ui-cdp] screenshot: ${SHOT}`);
  } catch (error) {
    console.error('[ui-cdp] could not capture page state:', error.message);
  }
  throw new Error(message);
}

async function main() {
  if (!NODE_LINK) throw new Error('KPV_UI_NODE_LINK is required');

  const pid = await waitForDevtools();
  log('webview pid', pid);

  let browser;
  try {
    browser = await puppeteer.connect({
      browserURL: `http://127.0.0.1:${DEVTOOLS_PORT}`,
      defaultViewport: null,
    });
    const page = await waitFor(async () => {
      const pages = await browser.pages();
      return pages.find((item) => /tauri|localhost|127\.0\.0\.1/.test(item.url())) || pages[0] || null;
    }, 30000, 'WebView page');
    page.setDefaultTimeout(45000);
    page.on('console', (message) => log('console', message.type(), message.text()));
    log('page', await page.url());

    await page.waitForSelector('[data-action="add"]', { visible: true });
    await visibleClick(page, '[data-action="add"]');
    await page.waitForSelector('#import-input', { visible: true });
    await page.$eval('#import-input', (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, NODE_LINK);
    await visibleClick(page, '[data-action="import"]');

    // A clean VLESS link applies without a result dialog. If the parser shows
    // warnings, accept the import through the visible confirmation button.
    await waitFor(async () => page.evaluate(() => {
      const result = document.querySelector('[data-action="apply-import"]');
      const input = document.querySelector('#import-input');
      return Boolean(result) || (!input && document.querySelector('[data-action="toggle"]'));
    }), 30000, 'import result');
    if (await page.$('[data-action="apply-import"]')) {
      await visibleClick(page, '[data-action="apply-import"]');
    }
    await waitFor(async () => page.evaluate(() => {
      const error = document.querySelector('.modal-error, .error-box');
      if (error) return false;
      return Boolean(document.querySelector('[data-action="toggle"]')) && !document.querySelector('#import-input');
    }), 30000, 'imported node');

    await visibleClick(page, '.connect-button[data-action="toggle"]');
    try {
      await page.waitForFunction(() => {
        const button = [...document.querySelectorAll('.connect-button[data-action="toggle"]')]
          .find((item) => item.offsetParent !== null);
        return button && /Отключиться|Disconnect/i.test(button.textContent || '');
      }, { timeout: 60000 });
    } catch {
      await failWithPage(page, 'UI did not reach the connected state');
    }
    log('connected in the real WebView');
    assertNoTcpListeners('ui-connected');
    await sleep(2000);

    // This request is issued by the shell UID inside the emulator. Its route
    // goes through tun0, the app's Xray core and the host VLESS test server.
    const response = adb(['shell', 'sh', CLIENT], { timeout: 90000 });
    log('http response', response.split(/\r?\n/)[0]);
    if (!/HTTP\/1\.0 200 OK/.test(response)) {
      await failWithPage(page, 'HTTP request through TUN did not return 200');
    }

    await waitFor(() => existsSync(HTTP_LOG) && /GET \//.test(readFileSync(HTTP_LOG, 'utf8')), 10000, 'host 8081 request');
    if (existsSync(DIRECT_LOG) && /GET \//.test(readFileSync(DIRECT_LOG, 'utf8'))) {
      await failWithPage(page, 'request reached 8080 directly; TUN was bypassed');
    }

    await visibleClick(page, '.connect-button[data-action="toggle"]');
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('.connect-button[data-action="toggle"]')]
        .find((item) => item.offsetParent !== null);
      return button && !/Отключиться|Disconnect/i.test(button.textContent || '');
    }, { timeout: 60000 });
    log('disconnected in the real WebView');

    await waitFor(() => {
      const services = adb(['shell', 'dumpsys', 'activity', 'services', PKG]);
      return !services.includes('KartoshkaVpnService');
    }, 15000, 'VPN service to stop after the UI disconnect');

    await page.screenshot({ path: SHOT, fullPage: false });
    log('UI_CDP_OK');
  } finally {
    try {
      adb(['forward', '--remove', `tcp:${DEVTOOLS_PORT}`]);
    } catch {
      // Best effort cleanup.
    }
    if (browser) await browser.disconnect().catch(() => {});
  }
}

main().catch((error) => {
  console.error('[ui-cdp] FAILED:', error.stack || error.message);
  process.exit(1);
});
