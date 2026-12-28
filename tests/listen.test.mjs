import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWakeFilePath, resolveRepoInfo } from '../src/paths.mjs';
import { presenceOf, readState, writeState } from '../src/presence.mjs';
import { BridgeStore } from '../src/store.mjs';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-listen-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const root = resolveRepoInfo(repo).repoRoot;
  const dbPath = path.join(dir, 'bridge.db');
  const store = new BridgeStore(dbPath);
  store.registerSession({ sessionId: 'agy-peer0001', engine: 'antigravity', repoPath: repo });
  const id = 'cc-aaaaaaaa';
  store.registerSession({ sessionId: id, engine: 'claude', repoPath: repo });
  const send = (type, summary = 'aviso', to = id) => store.sendMessage({ repoPath: repo, fromSessionId: 'agy-peer0001', to, type, summary });
  const readWake = () => JSON.parse(fs.readFileSync(getWakeFilePath(root, id), 'utf8'));
  return { dir, repo, root, dbPath, store, id, send, readWake };
}

test('configurações de coordenação têm padrões e validam', () => {
  const { store } = makeEnv();
  const s = store.getUserSettings();
  assert.equal(s.autonomy, 'por_tamanho');
  assert.equal(s.script_author, 'perguntar');
  assert.deepEqual(s.listen, { claude: true, codex: true, antigravity: true });
  assert.equal(s.wake_limit, 10);
  store.setUserSettings({ listen: { codex: false } });
  assert.deepEqual(store.getUserSettings().listen, { claude: true, codex: false, antigravity: true });
  for (const bad of [{ autonomy: 'x' }, { script_author: 'x' }, { wake_limit: 0 }, { wake_limit: 101 }, { wake_limit: 2.5 }, { listen: { outro: true } }, { listen: null }]) {
    assert.throws(() => store.setUserSettings(bad), /INVALID_SETTINGS/, JSON.stringify(bad));
  }
});

test('presença: ativa, escutando e fora, com validade', () => {
  const { root, id } = makeEnv();
  assert.equal(presenceOf(root, id), 'fora');
  writeState(root, id, { state: 'active' });
  assert.equal(presenceOf(root, id), 'ativa');
  assert.equal(presenceOf(root, id, Date.now() + 600001), 'fora');
  writeState(root, id, { state: 'listening', token: 't1' });
  assert.equal(presenceOf(root, id), 'escutando');
  assert.equal(presenceOf(root, id, Date.now() + 45001), 'fora');
  writeState(root, id, { state: 'idle' });
  assert.equal(presenceOf(root, id), 'fora');
});

test('estado corrompido é tratado como ausente e gravar mescla', () => {
  const { root, id } = makeEnv();
  writeState(root, id, { state: 'active', wakes: 3 });
  writeState(root, id, { state: 'idle' });
  assert.equal(readState(root, id).wakes, 3);
  fs.writeFileSync(path.join(root, '.agent-bridge', 'signals', `${id}.state.json`), '{quebrado');
  assert.equal(readState(root, id), null);
  assert.equal(presenceOf(root, id), 'fora');
});

test('sinal de despertar conta só mensagens que pedem ação', () => {
  const { send, readWake } = makeEnv();
  send('STATUS');
  assert.equal(readWake().wakeable, 0);
  send('QUESTION');
  assert.equal(readWake().wakeable, 1);
  assert.equal(readWake().count, 2);
});
