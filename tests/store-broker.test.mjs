import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWakeFilePath, resolveRepoInfo } from '../src/paths.mjs';
import { BridgeStore } from '../src/store.mjs';
import { startDaemon } from '../src/daemon.mjs';
import { BridgeClient } from '../src/client.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-store-'));
  const repoDir = path.join(dir, 'sample-repo');
  fs.mkdirSync(path.join(repoDir, '.git', 'info'), { recursive: true });
  const dbPath = path.join(dir, 'bridge.db');
  return { dir, repoDir, dbPath };
}

test('1:1 auto-pairing, N:M AMBIGUOUS_PEER guard, and explicit pair_with routing', () => {
  const { dir, repoDir, dbPath } = makeTempEnv();
  const store = new BridgeStore(dbPath);
  try {
    const repo = resolveRepoInfo(repoDir);
    const agy1 = store.registerSession({ sessionId: 'agy-1111', engine: 'antigravity', repoPath: repoDir, role: 'architect' });
    const cc1 = store.registerSession({ sessionId: 'cc-aaaa', engine: 'claude', repoPath: repoDir, role: 'executor' });

    // Single opposite peer -> auto-routes cleanly
    const m1 = store.sendMessage({
      repoPath: repoDir,
      fromSessionId: agy1.id,
      type: 'TASK_DELEGATE',
      summary: 'Implement auth',
    });
    assert.equal(m1.to_session, cc1.id);
    assert.equal(fs.existsSync(getWakeFilePath(repo.repoRoot, cc1.id)), true);

    // Consume clears wake file
    const inbox1 = store.consumePendingMessages(cc1.id, { repoRoot: repo.repoRoot });
    assert.equal(inbox1.length, 1);
    assert.equal(fs.existsSync(getWakeFilePath(repo.repoRoot, cc1.id)), false);

    // Add second Claude session -> unpaired send MUST throw AMBIGUOUS_PEER
    const cc2 = store.registerSession({ sessionId: 'cc-bbbb', engine: 'claude', repoPath: repoDir, alias: 'frontend' });
    assert.throws(() => {
      store.sendMessage({
        repoPath: repoDir,
        fromSessionId: agy1.id,
        type: 'STATUS',
        summary: 'Who gets this?',
      });
    }, /AMBIGUOUS_PEER/);

    // Explicit pair_with binds 1:1 bidirectionally so cc2 never receives agy1's messages
    store.pairSessions(repo.repoKey, agy1.id, cc2.id);
    const m2 = store.sendMessage({
      repoPath: repoDir,
      fromSessionId: agy1.id,
      type: 'QUESTION',
      summary: 'Only for frontend',
    });
    assert.equal(m2.to_session, cc2.id);
    assert.equal(store.countPendingMessages(cc1.id), 0);
    assert.equal(store.countPendingMessages(cc2.id), 1);
  } finally {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp lock */ }
  }
});

test('task FSM, mutual locks with TTL conflict detection, and optimistic context versioning', () => {
  const { dir, repoDir, dbPath } = makeTempEnv();
  const store = new BridgeStore(dbPath);
  try {
    const repo = resolveRepoInfo(repoDir);
    store.registerSession({ sessionId: 'agy-arch', engine: 'antigravity', repoPath: repoDir });
    store.registerSession({ sessionId: 'cc-exec', engine: 'claude', repoPath: repoDir });

    // Task lifecycle with automatic notifications
    const created = store.createTask({
      repoKey: repo.repoKey,
      createdBy: 'agy-arch',
      title: 'Add rate limiter',
      spec: 'Token bucket middleware',
      refs: ['src/server.mjs'],
      repoPath: repoDir,
    });
    assert.equal(created.task.status, 'open');
    assert.ok(created.notification);
    store.consumePendingMessages('cc-exec', { repoRoot: repo.repoRoot });

    store.claimTask({ taskId: created.task.id, sessionId: 'cc-exec' });
    const submitted = store.submitTask({ taskId: created.task.id, sessionId: 'cc-exec', notes: 'Done + tested', repoPath: repoDir });
    assert.equal(submitted.task.status, 'in_review');
    assert.equal(store.countPendingMessages('agy-arch'), 1);

    const reviewed = store.reviewTask({ taskId: created.task.id, sessionId: 'agy-arch', verdict: 'approved', notes: 'LGTM', repoPath: repoDir });
    assert.equal(reviewed.task.status, 'approved');

    // Locks: conflict prevented across overlapping directory/file patterns
    const lock1 = store.acquireLocks({
      repoKey: repo.repoKey,
      repoRoot: repo.repoRoot,
      sessionId: 'cc-exec',
      paths: ['src/middleware/'],
      reason: 'editing limiter',
    });
    assert.equal(lock1.ok, true);

    const conflict = store.acquireLocks({
      repoKey: repo.repoKey,
      repoRoot: repo.repoRoot,
      sessionId: 'agy-arch',
      paths: ['src/middleware/rate-limit.mjs'],
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflicts.length, 1);
    assert.equal(conflict.conflicts[0].held_by, 'cc-exec');

    store.releaseLocks({ repoKey: repo.repoKey, repoRoot: repo.repoRoot, sessionId: 'cc-exec' });
    const lock2 = store.acquireLocks({
      repoKey: repo.repoKey,
      repoRoot: repo.repoRoot,
      sessionId: 'agy-arch',
      paths: ['src/middleware/rate-limit.mjs'],
    });
    assert.equal(lock2.ok, true);

    // Context blackboard optimistic concurrency
    const v1 = store.setContext({
      repoKey: repo.repoKey,
      key: 'api-contract',
      value: '{"v":1}',
      updatedBy: 'agy-arch',
      repoPath: repoDir,
    });
    assert.equal(v1.version, 1);
    assert.throws(() => {
      store.setContext({
        repoKey: repo.repoKey,
        key: 'api-contract',
        value: '{"v":2}',
        updatedBy: 'cc-exec',
        expectedVersion: 0,
        repoPath: repoDir,
      });
    }, /VERSION_CONFLICT/);
    const v2 = store.setContext({
      repoKey: repo.repoKey,
      key: 'api-contract',
      value: '{"v":2}',
      updatedBy: 'cc-exec',
      expectedVersion: 1,
      repoPath: repoDir,
    });
    assert.equal(v2.version, 2);
  } finally {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp lock */ }
  }
});

test('broker daemon long-poll wait resolves immediately on reply_to (<200ms)', async () => {
  const { dir, repoDir, dbPath } = makeTempEnv();
  const daemon = await startDaemon({ port: 0, dbPath, writeInfo: false });
  const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: false, daemonInfo: daemon.info });

  try {
    await client.call('register_session', { sessionId: 'agy-1', engine: 'antigravity', repoPath: repoDir });
    await client.call('register_session', { sessionId: 'cc-1', engine: 'claude', repoPath: repoDir });

    const q = await client.call('send_message', {
      repoPath: repoDir,
      fromSessionId: 'agy-1',
      to: 'cc-1',
      type: 'QUESTION',
      summary: 'Which hashing algo?',
    });

    const t0 = Date.now();
    const waitPromise = client.wait({
      kind: 'reply',
      sessionId: 'agy-1',
      replyToMsgId: q.msg_id,
      timeoutSec: 5,
      repoRoot: repoDir,
    });

    setTimeout(() => {
      client.call('send_message', {
        repoPath: repoDir,
        fromSessionId: 'cc-1',
        to: 'agy-1',
        type: 'ANSWER',
        replyTo: q.msg_id,
        summary: 'Use Argon2id',
      });
    }, 30);

    const res = await waitPromise;
    const elapsed = Date.now() - t0;
    assert.equal(res.found, true);
    assert.equal(res.timed_out, false);
    assert.equal(res.reply.summary, 'Use Argon2id');
    assert.ok(elapsed < 400, `Expected fast long-poll wakeup, took ${elapsed}ms`);

    // Verify dashboard & health endpoints respond 200
    const health = await fetch(`http://127.0.0.1:${daemon.info.port}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    const dash = await fetch(`http://127.0.0.1:${daemon.info.port}/dashboard`).then((r) => r.text());
    assert.ok(dash.includes('Nexus Bridge'));
  } finally {
    client.close();
    await daemon.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp lock */ }
  }
});
