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
