import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifyLock, projectLabelScheme } from './verify-lock.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

const LABELS = JSON.stringify({
  labelSchemeVersion: '1.0.0', provisional: false,
  bands: [{ bandId: 'b', min: 60, name: 'B', color: '#000' }, { bandId: 'a', min: 85, name: 'A' }],
  offLadder: { invalid: { name: 'Invalid' } },
});
const FILES = {
  'harness/scan-v2.mjs': '// scan\n',
  'packages/scan-engine/config/label-scheme.json': LABELS,
  'packages/scan-engine/lib/tiers.mjs': "const BIN = '/home/someone/bin/claude';\n",
  'packages/scan-engine/taskbanks/payments.json': '{"tasks":[]}',
};
const PUBLISHED_TIERS = "const BIN = '/path/to/claude';\n";

function hashOf(path, content) {
  return sha(path.endsWith('config/label-scheme.json') ? projectLabelScheme(content) : content);
}

function repo({ exception = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'verify-lock-'));
  const files = Object.entries(FILES).map(([path, c]) => ({ path, sha256: hashOf(path, c) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const instrumentHash = sha(files.map((f) => `${f.path}\0${f.sha256}`).join('\n'));
  write(root, 'instrument-lock.json', JSON.stringify({ instrumentHash, files }));
  for (const [path, c] of Object.entries(FILES)) {
    if (!path.includes('/taskbanks/')) write(root, path, c);
  }
  if (exception) {
    write(root, 'packages/scan-engine/lib/tiers.mjs', PUBLISHED_TIERS);
    write(root, 'PUBLISHED-EXCEPTIONS.json', JSON.stringify({ exceptions: [{
      path: 'packages/scan-engine/lib/tiers.mjs',
      lockedSha256: hashOf('x', FILES['packages/scan-engine/lib/tiers.mjs']),
      publishedSha256: sha(PUBLISHED_TIERS),
      change: 'line 1 path', reason: 'local path',
    }] }));
  }
  return root;
}

function write(root, rel, content) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

test('a faithful copy passes, with the task bank counted as held out', () => {
  const r = verifyLock(repo());
  assert.deepEqual(r.failures, []);
  assert.equal(r.summary, 'verified 3 of 4 locked files; 1 held out; 0 disclosed exceptions');
});

test('one changed byte in a locked file fails', () => {
  const root = repo();
  write(root, 'harness/scan-v2.mjs', '// scan!\n');
  assert.match(verifyLock(root).failures.join('\n'), /harness\/scan-v2\.mjs/);
});

test('a missing locked file that is not a task bank fails', () => {
  const root = repo();
  rmSync(join(root, 'harness/scan-v2.mjs'));
  assert.match(verifyLock(root).failures.join('\n'), /missing: harness\/scan-v2\.mjs/);
});

test('a task bank present in the repo fails', () => {
  const root = repo();
  write(root, 'packages/scan-engine/taskbanks/payments.json', FILES['packages/scan-engine/taskbanks/payments.json']);
  assert.match(verifyLock(root).failures.join('\n'), /task bank must not be published/);
});

test('label-scheme is hashed as the lock projects it: cosmetic fields free, edges locked', () => {
  const root = repo();
  write(root, 'packages/scan-engine/config/label-scheme.json', LABELS.replace('"name":"B"', '"name":"Renamed"'));
  assert.deepEqual(verifyLock(root).failures, []);
  write(root, 'packages/scan-engine/config/label-scheme.json', LABELS.replace('"min":60', '"min":61'));
  assert.match(verifyLock(root).failures.join('\n'), /label-scheme/);
});

test('the lock file must hash to its own instrumentHash', () => {
  const root = repo();
  write(root, 'instrument-lock.json', JSON.stringify({ ...JSON.parse(JSON.stringify({ instrumentHash: 'f'.repeat(64), files: [] })) }));
  assert.match(verifyLock(root).failures.join('\n'), /instrumentHash/);
});

test('an unlisted change to the exception file fails; a disclosed one passes', () => {
  const plain = repo();
  write(plain, 'packages/scan-engine/lib/tiers.mjs', PUBLISHED_TIERS);
  assert.match(verifyLock(plain).failures.join('\n'), /tiers\.mjs/);

  const disclosed = repo({ exception: true });
  const r = verifyLock(disclosed);
  assert.deepEqual(r.failures, []);
  assert.equal(r.summary, 'verified 2 of 4 locked files; 1 held out; 1 disclosed exceptions');
});

test('a disclosed exception fails when the published copy drifts from its recorded hash', () => {
  const root = repo({ exception: true });
  write(root, 'packages/scan-engine/lib/tiers.mjs', "const BIN = '/elsewhere';\n");
  assert.match(verifyLock(root).failures.join('\n'), /tiers\.mjs/);
});

test('an exception must point at the locked hash it replaces', () => {
  const root = repo({ exception: true });
  const ex = { exceptions: [{ path: 'packages/scan-engine/lib/tiers.mjs', lockedSha256: '0'.repeat(64), publishedSha256: sha(PUBLISHED_TIERS) }] };
  write(root, 'PUBLISHED-EXCEPTIONS.json', JSON.stringify(ex));
  assert.match(verifyLock(root).failures.join('\n'), /lockedSha256/);
});
