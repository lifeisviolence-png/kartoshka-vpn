import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

function handlerCommands() {
  const source = read('plugins/src/lib.rs');
  const match = source.match(/generate_handler!\[([\s\S]*?)\]/);
  assert.ok(match, 'generate_handler! list must exist');
  return [...match[1].matchAll(/commands::([a-z0-9_]+)/g)].map((item) => item[1]);
}

function permissionCommands() {
  const source = read('plugins/build.rs');
  const match = source.match(/const COMMANDS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  assert.ok(match, 'COMMANDS list must exist');
  return [...match[1].matchAll(/"([a-z0-9_]+)"/g)].map((item) => item[1]);
}

function javascriptCommands() {
  const source = read('src/android-bridge.js');
  const calls = new Set();
  for (const match of source.matchAll(/plugin\('([a-z0-9_]+)'/g)) calls.add(match[1]);
  for (const match of source.matchAll(/plugin:vpn\|([a-z0-9_]+)/g)) calls.add(match[1]);
  return [...calls];
}

test('каждая команда плагина получает permission и попадает в default', () => {
  const handlers = handlerCommands();
  const permissions = permissionCommands();
  const defaults = read('plugins/permissions/default.toml');

  assert.ok(handlers.length > 0, 'plugin must register at least one command');
  for (const command of handlers) {
    assert.ok(
      permissions.includes(command),
      `command ${command} is missing from plugins/build.rs COMMANDS`
    );
    const identifier = `allow-${command.replaceAll('_', '-')}`;
    assert.match(
      defaults,
      new RegExp(`"${identifier}"`),
      `default permission must include ${identifier}`
    );
  }
});

test('каждый вызов plugin:vpn из JS объявлен в permissions и capabilities', () => {
  const permissions = permissionCommands();
  const defaults = read('plugins/permissions/default.toml');
  const capabilities = JSON.parse(read('src-tauri/capabilities/default.json'));
  const commands = javascriptCommands();

  assert.ok(commands.length > 0, 'android-bridge.js must call at least one vpn command');
  assert.ok(
    capabilities.permissions.includes('vpn:default'),
    'capabilities/default.json must include vpn:default'
  );
  for (const command of commands) {
    assert.ok(
      permissions.includes(command),
      `JS command ${command} is missing from plugins/build.rs COMMANDS`
    );
    const identifier = `allow-${command.replaceAll('_', '-')}`;
    assert.match(
      defaults,
      new RegExp(`"${identifier}"`),
      `JS command ${command} is missing ${identifier} in plugins/permissions/default.toml`
    );
  }
});

test('Android TUN does not advertise IPv6 by default on IPv4-only proxy exits', () => {
  const source = read('plugins/android/src/main/java/com/plugin/vpn/KartoshkaVpnService.kt');
  assert.doesNotMatch(source, /addRoute\("::",\s*0\)/);
  assert.doesNotMatch(source, /addAddress\("fd00::2"/);
  assert.match(source, /ERR_CONNECTION_CLOSED/);
});

test('Android core recovery establishes replacement TUN before stopping old core', () => {
  const source = read('plugins/android/src/main/java/com/plugin/vpn/KartoshkaVpnService.kt');
  const replacement = source.indexOf('val (pfd, xrayConfig) = establishTun(bundleJson)');
  const stop = source.indexOf('stopCore()', replacement);
  assert.ok(replacement >= 0 && stop > replacement, 'restart must establish replacement TUN first');
});
