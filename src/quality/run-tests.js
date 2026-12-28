/**
 * Runs the whole backend test suite with the runner each file was written for.
 *
 * Most files use Node's built-in runner (`node:test`); the older ones use Jest
 * globals. Jest cannot load the `node:test` files, so they are split here.
 *
 *   npm test                    the node:test files (no database needed)
 *   npm run test:integration    the Jest files; these write test tenants, so
 *                               point DATABASE_URL at a disposable database
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const TEST_DIRS = ['src/tests', 'src/tests-node'];

function listTestFiles() {
  return TEST_DIRS.flatMap((dir) => fs.readdirSync(path.join(ROOT, dir))
    .filter((name) => /\.test\.(?:js|cjs)$/.test(name))
    .map((name) => `${dir}/${name}`))
    .sort();
}

function usesNodeRunner(file) {
  return /['"]node:test['"]/.test(fs.readFileSync(path.join(ROOT, file), 'utf8'));
}

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  return result.status ?? 1;
}

function main(target = 'unit') {
  const files = listTestFiles();
  const nodeFiles = files.filter(usesNodeRunner);
  const jestFiles = files.filter((file) => !usesNodeRunner(file));
  if (target === 'integration') {
    return run([require.resolve('jest/bin/jest'), '--runInBand', '--runTestsByPath', ...jestFiles]);
  }
  return run(['--test', ...nodeFiles]);
}

if (require.main === module) process.exit(main(process.argv[2]));

module.exports = { listTestFiles, usesNodeRunner };
