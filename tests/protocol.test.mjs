import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalizePath,
  matchesLockPattern,
  resolveRepoInfo,
  toCommandPath,
  toRepoRelativePath,
} from '../src/paths.mjs';
import {
  computeWireMetrics,
  deriveSessionId,
  formatCompactMessage,
  formatInboxBlock,
  preparePayload,
} from '../src/protocol.mjs';

test('deriveSessionId produces deterministic compact engine-prefixed IDs', () => {
  assert.equal(deriveSessionId('antigravity', '1BBC6037-B326-4BFE'), 'agy-1bbc6037');
  assert.equal(deriveSessionId('claude', '8f21a9bc-1234-5678'), 'cc-8f21a9bc');
  assert.match(deriveSessionId('claude', null), /^cc-[0-9a-f]{8}$/);
});

test('paths handle git repo roots, relative normalization, and lock pattern matching', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-paths-'));
  try {
    const sub = path.join(tmp, 'src', 'auth');
    fs.mkdirSync(path.join(tmp, '.git'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });

    const infoRoot = resolveRepoInfo(tmp);
    const infoSub = resolveRepoInfo(sub);
    assert.equal(infoRoot.isGitRepo, true);
    assert.equal(infoRoot.repoKey, infoSub.repoKey);
    assert.equal(canonicalizePath(infoRoot.repoRoot), canonicalizePath(infoSub.repoRoot));

    const rel = toRepoRelativePath(infoRoot.repoRoot, path.join(sub, 'jwt.mjs'));
    assert.equal(rel, 'src/auth/jwt.mjs');

    assert.equal(matchesLockPattern('src/auth/jwt.mjs', 'src/auth/'), true);
    assert.equal(matchesLockPattern('src/auth/jwt.mjs', 'src/auth'), true);
    assert.equal(matchesLockPattern('src/auth/jwt.mjs', 'src/auth/jwt.mjs'), true);
    assert.equal(matchesLockPattern('src/auth/jwt.mjs', 'src/auth/*.mjs'), true);
    assert.equal(matchesLockPattern('src/api/routes.mjs', 'src/auth/'), false);
    assert.equal(matchesLockPattern('src/auth/sub/deep.ts', 'src/**/*.ts'), true);

    assert.equal(toCommandPath('c:\\projetos\\código\\conector MCP\\bin\\bridge.mjs').includes('\\'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('preparePayload offloads large bodies >1200 chars and saves >75% tokens', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proto-'));
  try {
    const largeBody = 'Detailed diff analysis line: jwt token verification edge case in handler.mjs\n'.repeat(160);
    assert.ok(largeBody.length > 10000);

    const payload = preparePayload({
      msgId: 'm_deadbeef',
      repoRoot: tmp,
      summary: 'Adversarial security review complete',
      action: 'Fix replay check in rotateToken()',
      refs: ['src/auth/refresh.mjs:40-90'],
      body: largeBody,
    });

    assert.ok(payload.artifactPath);
    assert.equal(payload.artifactPath, '.agent-bridge/artifacts/m_deadbeef.md');
    const savedPath = path.join(tmp, payload.artifactPath);
    assert.equal(fs.readFileSync(savedPath, 'utf8'), largeBody.trim());

    const compact = formatCompactMessage({
      id: 'm_deadbeef',
      from_session: 'agy-12345678',
      from_engine: 'antigravity',
      from_role: 'reviewer',
      to_session: 'cc-87654321',
      type: 'REVIEW_RES',
      priority: 'high',
      task_id: 't_abc',
      summary: payload.summary,
      refs: payload.refs,
      body_inline: payload.bodyInline,
      action: payload.action,
    });

    const metrics = computeWireMetrics(payload.rawBytes, compact);
    const reductionPct = Math.round(((metrics.rawBytes - metrics.wireBytes) / metrics.rawBytes) * 100);
    assert.ok(reductionPct >= 85, `Expected >=85% byte reduction, got ${reductionPct}%`);
    assert.ok(metrics.tokensSavedEst > 2000);

    const block = formatInboxBlock([
      {
        id: 'm_1',
        from_session: 'cc-1',
        from_engine: 'claude',
        type: 'ANSWER',
        priority: 'normal',
        summary: 'All green',
      },
    ], 'agy-1');
    assert.ok(block.includes('<BRIDGE_INBOX to="agy-1" count="1">'));
    assert.ok(!block.includes('REFS:'));
    assert.ok(!block.includes('BODY:'));
    assert.ok(!block.includes('ACTION:'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
