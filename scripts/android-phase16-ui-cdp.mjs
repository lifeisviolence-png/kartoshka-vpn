#!/usr/bin/env node
// Phase 1.6 end-to-end UI test.
//
// Drives the real Tauri WebView over the Chrome DevTools Protocol, imports a
// VLESS node through the visible "add" dialog, presses the real Connect button,
// waits for the tunnel, runs an HTTP request from the emulator through TUN to
// the host test server, then presses Disconnect. If a Tauri permission for
// android_connect/android_disconnect is missing, the invoke rejects, the UI
// never reaches the connected state and this script exits non-zero.
//
// The WebView devtools socket exposes a page-level endpoint in /json/list. We
// connect to that endpoint directly instead of using Puppeteer's browser-level
// target discovery: Chrome 113 WebView does not always publish targets through
// the browser endpoint, and Puppeteer then sees an empty pages() list.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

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

function assertHealthSocketMode(state) {
  const kind = adb(['shell', 'run-as', PKG, 'stat', '-c', '%F', 'files/health.sock']).trim();
  const mode = adb(['shell', 'run-as', PKG, 'stat', '-c', '%a', 'files/health.sock']).trim();
  if (kind !== 'socket' || mode !== '600') {
    throw new Error(`health socket must be a 0600 Unix socket (${state}): type=${kind} mode=${mode}`);
  }
  log(`health socket is a 0600 Unix socket (${state})`);
}

function findDevtoolsPid() {
  const output = adb(['shell', 'cat', '/proc/net/unix']);
  const matches = [...output.matchAll(/webview_devtools_remote[_-]?(\d+)/g)];
  if (!matches.length) return null;
  return matches[matches.length - 1][1];
}

async function waitForDevtools() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const pid = findDevtoolsPid();
    if (pid) {
      try {
        adb(['forward', `tcp:${DEVTOOLS_PORT}`, `localabstract:webview_devtools_remote_${pid}`]);
        const response = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/version`);
        if (response.ok) {
          const version = await response.json();
          log('devtools', version.Browser || 'connected');
          return pid;
        }
      } catch {
        // Retry until the forwarding socket is ready.
      }
    }
    await sleep(500);
  }
  throw new Error('timeout waiting for WebView devtools socket');
}

async function listTargets() {
  const response = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`);
  if (!response.ok) throw new Error(`/json/list returned ${response.status}`);
  return response.json();
}

async function waitForPageTarget() {
  const deadline = Date.now() + 60000;
  let last = [];
  while (Date.now() < deadline) {
    try {
      last = await listTargets();
      const page = last.find((item) => item.type === 'page' && /tauri|localhost|127\.0\.0\.1/.test(item.url || ''))
        || last.find((item) => item.type === 'page')
        || last.find((item) => item.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) {
        log('page target', JSON.stringify({ type: page.type, url: page.url, title: page.title }));
        return page;
      }
    } catch (error) {
      last = [{ error: error.message }];
    }
    await sleep(500);
  }
  throw new Error(`timeout waiting for WebView page target; last /json/list: ${JSON.stringify(last)}`);
}

class CdpPage {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result || {});
      } else if (message.method === 'Runtime.consoleAPICalled') {
        const args = (message.params?.args || [])
          .map((item) => item.value ?? item.description ?? item.type)
          .join(' ');
        console.log(`[ui-cdp console:${message.params?.type || 'log'}]`, args);
      } else if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params?.exceptionDetails;
        console.error('[ui-cdp exception]', details?.exception?.description || details?.text || 'unknown');
      } else if (message.method === 'Log.entryAdded') {
        const entry = message.params?.entry;
        console.log(`[ui-cdp log:${entry?.level || 'info'}]`, entry?.text || '');
      }
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`page evaluation failed: ${detail}`);
    }
    return result.result?.value;
  }

  async waitFor(expression, timeoutMs, description) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(expression)) return true;
      } catch (error) {
        lastError = error;
      }
      await sleep(500);
    }
    throw new Error(`timeout waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
  }

  async click(selector) {
    const clicked = await this.evaluate(`(() => {
      const elements = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const element = elements.find((item) => item.offsetParent !== null && !item.disabled);
      if (!element) return false;
      element.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`visible element not found: ${selector}`);
  }

  async bodyText() {
    return this.evaluate('document.body?.innerText || ""');
  }

  async pageState() {
    return this.evaluate(`(() => ({
      text: (document.body?.innerText || '').slice(0, 1600),
      input: Boolean(document.querySelector('#import-input')),
      inputValue: document.querySelector('#import-input')?.value || '',
      apply: Boolean(document.querySelector('[data-action="apply-import"]')),
      toggle: Boolean(document.querySelector('[data-action="toggle"]')),
      modalError: document.querySelector('.modal-error')?.innerText || '',
      errorBox: document.querySelector('.error-box')?.innerText || '',
      modal: (document.querySelector('.modal')?.innerText || '').slice(0, 1000)
    }))()`);
  }

  async screenshot(path) {
    try {
      const result = await this.send('Page.captureScreenshot', { format: 'png' }, 15000);
      writeFileSync(path, Buffer.from(result.data, 'base64'));
      log(`screenshot saved: ${path}`);
      return true;
    } catch (error) {
      // A screenshot is an artifact, not a functional assertion. WebView 113
      // sometimes stops answering Page.captureScreenshot after the VPN service
      // is stopped; the tunnel checks above are already conclusive.
      console.error('[ui-cdp] screenshot failed:', error.message);
      return false;
    }
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Best effort.
    }
  }
}

async function connectPage() {
  const target = await waitForPageTarget();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout opening page WebSocket')), 15000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    ws.addEventListener('error', (event) => {
      clearTimeout(timer);
      reject(new Error(`page WebSocket error: ${event.message || 'unknown'}`));
    }, { once: true });
  });
  const page = new CdpPage(ws);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Log.enable');
  log('page', target.url || '(no url)');
  return page;
}

async function failWithPage(page, message) {
  try {
    const text = await page.bodyText();
    console.error('[ui-cdp] page text tail:\n' + text.slice(-4000));
    await page.screenshot(SHOT);
    console.error(`[ui-cdp] screenshot: ${SHOT}`);
    try {
      adb(['shell', 'uiautomator', 'dump', '/sdcard/kpv-ui-cdp.xml']);
      writeFileSync('/tmp/kpv-ui-cdp.xml', adb(['shell', 'cat', '/sdcard/kpv-ui-cdp.xml']));
      console.error('[ui-cdp] ui dump: /tmp/kpv-ui-cdp.xml');
    } catch (dumpError) {
      console.error('[ui-cdp] ui dump failed:', dumpError.message);
    }
  } catch (error) {
    console.error('[ui-cdp] could not capture page state:', error.message);
  }
  throw new Error(message);
}

async function main() {
  if (!NODE_LINK) throw new Error('KPV_UI_NODE_LINK is required');

  const pid = await waitForDevtools();
  log('webview pid', pid);
  const page = await connectPage();

  try {
    await page.waitFor(`(() => {
      const element = document.querySelector('[data-action="add"]');
      return Boolean(element && element.offsetParent !== null);
    })()`, 30000, 'add button');
    await page.click('[data-action="add"]');
    await page.waitFor(`(() => {
      const input = document.querySelector('#import-input');
      return Boolean(input && input.offsetParent !== null);
    })()`, 30000, 'import input');
    await page.evaluate(`(() => {
      const input = document.querySelector('#import-input');
      input.value = ${JSON.stringify(NODE_LINK)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    log('url parse', JSON.stringify(await page.evaluate(`(() => {
      const url = new URL(${JSON.stringify(NODE_LINK)});
      return {
        href: url.href,
        pathname: url.pathname,
        host: url.host,
        hostname: url.hostname,
        port: url.port,
        username: url.username,
        hash: url.hash,
        search: url.search,
        userAgent: navigator.userAgent
      };
    })()`)));
    log('import input ready', JSON.stringify(await page.pageState()));
    await page.click('[data-action="import"]');

    // A clean VLESS link applies without a result dialog. If the parser shows
    // warnings, accept the import through the visible confirmation button.
    let importState = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      importState = await page.pageState();
      log(`import state ${attempt}`, JSON.stringify(importState));
      if (importState.apply || (!importState.input && importState.toggle)) break;
      await sleep(1000);
    }
    if (importState?.apply) {
      await page.click('[data-action="apply-import"]');
    }
    let importedState = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      importedState = await page.pageState();
      if (importedState.toggle && !importedState.input
        && !importedState.modalError && !importedState.errorBox) break;
      if (attempt % 5 === 0) log(`post-import state ${attempt}`, JSON.stringify(importedState));
      await sleep(1000);
    }
    if (!importedState?.toggle || importedState.input
      || importedState.modalError || importedState.errorBox) {
      await failWithPage(page, `imported node not ready: ${JSON.stringify(importedState)}`);
    }

    await page.click('.connect-button[data-action="toggle"]');
    try {
      await page.waitFor(`(() => {
        const button = [...document.querySelectorAll('.connect-button[data-action="toggle"]')]
          .find((item) => item.offsetParent !== null);
        return Boolean(button && /Отключиться|Disconnect/i.test(button.textContent || ''));
      })()`, 60000, 'connected state');
    } catch {
      await failWithPage(page, 'UI did not reach the connected state');
    }
    log('connected in the real WebView');
    assertNoTcpListeners('ui-connected');
    assertHealthSocketMode('ui-connected');
    await sleep(2000);

    // This request is issued by the shell UID inside the emulator. Its route
    // goes through tun0, the app's Xray core and the host VLESS test server.
    // TEST-NET-3 is deliberately not private: production "auto" routing sends
    // 10.0.0.0/8 directly, so 10.0.2.2 would bypass the proxy and prove
    // nothing about TUN -> VLESS.
    const response = adb(['shell', 'sh', CLIENT, '203.0.113.1', '8080'], { timeout: 90000 });
    log('http response', response.split(/\r?\n/)[0]);
    if (!/HTTP\/1\.0 200 OK/.test(response)) {
      await failWithPage(page, 'HTTP request through TUN did not return 200');
    }

    const deadline = Date.now() + 10000;
    let hostSawRequest = false;
    while (Date.now() < deadline) {
      if (existsSync(HTTP_LOG) && /GET \//.test(readFileSync(HTTP_LOG, 'utf8'))) {
        hostSawRequest = true;
        break;
      }
      await sleep(500);
    }
    if (!hostSawRequest) await failWithPage(page, 'host 8081 did not receive the request');
    if (existsSync(DIRECT_LOG) && /GET \//.test(readFileSync(DIRECT_LOG, 'utf8'))) {
      await failWithPage(page, 'request reached 8080 directly; TUN was bypassed');
    }

    // Capture the connected state while the WebView is still rendering the
    // tunnel. The post-disconnect capture below is best-effort only.
    await page.screenshot(SHOT);

    await page.click('.connect-button[data-action="toggle"]');
    await page.waitFor(`(() => {
      const button = [...document.querySelectorAll('.connect-button[data-action="toggle"]')]
        .find((item) => item.offsetParent !== null);
      return Boolean(button && !/Отключиться|Disconnect/i.test(button.textContent || ''));
    })()`, 60000, 'disconnected state');
    log('disconnected in the real WebView');

    const stopDeadline = Date.now() + 15000;
    let stopped = false;
    while (Date.now() < stopDeadline) {
      const services = adb(['shell', 'dumpsys', 'activity', 'services', PKG]);
      if (!services.includes('KartoshkaVpnService')) {
        stopped = true;
        break;
      }
      await sleep(500);
    }
    if (!stopped) await failWithPage(page, 'VPN service did not stop after the UI disconnect');

    await page.screenshot(SHOT);
    log('UI_CDP_OK');
  } finally {
    try {
      adb(['forward', '--remove', `tcp:${DEVTOOLS_PORT}`]);
    } catch {
      // Best effort cleanup.
    }
    page.close();
  }
}

main().catch((error) => {
  console.error('[ui-cdp] FAILED:', error.stack || error.message);
  process.exit(1);
});
