#!/usr/bin/env node
// Fails when a tests/*.test.js file is not executed by any GitHub workflow.
// A workflow command that uses the glob `tests/*.test.js` (or the `tests`
// directory) covers every file; an explicit list must contain every file.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const testsDir = join(root, 'tests');
const workflowsDir = join(root, '.github', 'workflows');

const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort();
if (!testFiles.length) {
  console.error('TEST_COVERAGE_FAIL: no tests/*.test.js files found');
  process.exit(1);
}

const workflows = readdirSync(workflowsDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .sort();
const covered = new Set();
const explicit = new Map();
const allPattern = /tests\/\*\.test\.js|tests\/\*\*\/\*\.test\.js|--test\s+tests(?:\s|$)/;

for (const name of workflows) {
  const text = readFileSync(join(workflowsDir, name), 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('node --test') && !line.includes('node --test')) continue;
    if (!line.includes('--test')) continue;
    if (allPattern.test(line)) {
      for (const file of testFiles) covered.add(file);
      continue;
    }
    const found = line.match(/tests\/[A-Za-z0-9_.-]+\.test\.js/g) || [];
    for (const item of found) {
      const file = item.slice('tests/'.length);
      if (!testFiles.includes(file)) {
        console.error(`TEST_COVERAGE_FAIL: ${name} references a missing test file: ${item}`);
        process.exit(1);
      }
      explicit.set(file, name);
      covered.add(file);
    }
  }
}

const missing = testFiles.filter((file) => !covered.has(file));
if (missing.length) {
  console.error('TEST_COVERAGE_FAIL: these tests are not run by any workflow:');
  for (const file of missing) console.error(`  tests/${file}`);
  console.error('Add `node --test tests/*.test.js` to a workflow or list the file explicitly.');
  process.exit(1);
}

// A test that is only listed by one platform still runs somewhere, but report
// the explicit lists so a future edit cannot silently drop a file.
for (const [file, workflow] of [...explicit.entries()].sort()) {
  console.log(`explicit: tests/${file} (${workflow})`);
}
console.log(`TEST_COVERAGE_OK files=${testFiles.length} workflows=${workflows.length}`);
