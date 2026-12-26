import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateHook, extractApplyPatchPaths } from '../src/hooks.mjs';
import { resolveRepoInfo } from '../src/paths.mjs';
import { deriveSessionId } from '../src/protocol.mjs';
import { BridgeStore } from '../src/store.mjs';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  const agent = store.registerSession({ sessionId: 'cc-agent001', engine: 'claude', repoPath: repo });
  return { dir, repo, store, agent };
}

test('deriveSessionId usa o prefixo cdx- para o Codex', () => {
  assert.equal(deriveSessionId('codex', 'thr_abc12345'), 'cdx-thrabc12');
  assert.match(deriveSessionId('codex', null), /^cdx-[0-9a-f]{8}$/);
});

test('extractApplyPatchPaths lê todos os arquivos do patch', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.mjs\n@@\n-x\n+y\n*** Add File: docs\\b.md\n+oi\n*** Update File: src/c.mjs\n*** Move to: src/d.mjs\n*** Delete File: old/e.txt\n*** Update File: src/a.mjs\n*** End Patch';
  assert.deepEqual(extractApplyPatchPaths(patch), ['src/a.mjs', 'docs\\b.md', 'src/c.mjs', 'src/d.mjs', 'old/e.txt']);
  assert.deepEqual(extractApplyPatchPaths('*** Begin Patch\r\n*** Add File: pasta com espaço/x.md\r\n*** End Patch'), ['pasta com espaço/x.md']);
  assert.deepEqual(extractApplyPatchPaths(undefined), []);
});

test('Codex: SessionStart injeta banner cdx-, PreToolUse nega patch com arquivo bloqueado, Stop evita laço', () => {
  const { dir, repo, store } = makeEnv();
  const dbPath = path.join(dir, 'bridge.db');
  const start = evaluateHook({ engine: 'codex', event: 'SessionStart', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' } });
  assert.match(start.hookSpecificOutput.additionalContext, /session_id="cdx-thrabc12"/);
  assert.equal(store.getSession('cdx-thrabc12').engine, 'codex');
  const r = resolveRepoInfo(repo);
  store.acquireLocks({ repoKey: r.repoKey, repoRoot: r.repoRoot, sessionId: 'cc-agent001', paths: ['src/'], reason: 'refactor' });
  const pre = evaluateHook({ engine: 'codex', event: 'PreToolUse', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** Update File: src/x.mjs\n*** End Patch' } } });
  assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(pre.hookSpecificOutput.permissionDecisionReason, /src\/x\.mjs/);
  const free = evaluateHook({ engine: 'codex', event: 'PreToolUse', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** End Patch' } } });
  assert.deepEqual(free, {});
  store.sendMessage({ repoPath: repo, fromSessionId: 'cc-agent001', to: 'cdx-thrabc12', type: 'QUESTION', summary: 'oi?' });
  assert.deepEqual(evaluateHook({ engine: 'codex', event: 'Stop', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, stop_hook_active: true } }), {});
  const stop = evaluateHook({ engine: 'codex', event: 'Stop', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, stop_hook_active: false } });
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /oi\?/);
});
