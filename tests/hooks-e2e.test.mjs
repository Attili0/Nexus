import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BridgeStore } from '../src/store.mjs';
import { evaluateHook } from '../src/hooks.mjs';
import { installGlobal, installRepo, runDoctor, uninstallGlobal, uninstallRepo } from '../src/installer.mjs';
import { resolveRepoInfo } from '../src/paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_BIN = path.resolve(__dirname, '..', 'bin', 'bridge.mjs');

test('Antigravity and Claude Code hooks enforce strict schemas, mutual locks, and loop-free Stop', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hooks-home-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hooks-repo-'));
  fs.mkdirSync(path.join(repoDir, '.git', 'info'), { recursive: true });
  const dbPath = path.join(tmpHome, 'bridge.db');
  const repo = resolveRepoInfo(repoDir);

  try {
    // 1. Antigravity SessionStart emits strict protojson injectSteps only
    const agyStart = evaluateHook({
      engine: 'antigravity',
      event: 'SessionStart',
      dbPath,
      payload: {
        conversationId: '1bbc6037-b326-4bfe',
        workspacePaths: [repoDir],
        hookEventName: 'SessionStart',
      },
    });
    assert.deepEqual(Object.keys(agyStart), ['injectSteps']);
    assert.ok(agyStart.injectSteps[0].systemMessage.systemMessage.includes('session_id="agy-1bbc6037"'));

    // 2. Claude Code UserPromptSubmit registers cc-a1b2c3d4
    const ccPrompt = evaluateHook({
      engine: 'claude',
      event: 'UserPromptSubmit',
      dbPath,
      payload: {
        session_id: 'a1b2c3d4-9999-0000',
        cwd: repoDir,
        hook_event_name: 'UserPromptSubmit',
      },
    });
    assert.equal(ccPrompt.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.ok(ccPrompt.hookSpecificOutput.additionalContext.includes('session_id="cc-a1b2c3d4"'));

    // 3. Antigravity acquires lock -> Claude PreToolUse DENIES edit; Antigravity allows
    const store = new BridgeStore(dbPath);
    try {
      store.acquireLocks({
        repoKey: repo.repoKey,
        repoRoot: repo.repoRoot,
        sessionId: 'agy-1bbc6037',
        paths: ['src/core/'],
        reason: 'refactoring engine',
      });

      const ccBlocked = evaluateHook({
        engine: 'claude',
        event: 'PreToolUse',
        dbPath,
        payload: {
          session_id: 'a1b2c3d4-9999-0000',
          cwd: repoDir,
          tool_name: 'Edit',
          tool_input: { file_path: path.join(repoDir, 'src', 'core', 'engine.ts') },
        },
      });
      assert.equal(ccBlocked.hookSpecificOutput.permissionDecision, 'deny');
      assert.ok(ccBlocked.hookSpecificOutput.permissionDecisionReason.includes('agy-1bbc6037'));

      const agyAllowed = evaluateHook({
        engine: 'antigravity',
        event: 'PreToolUse',
        dbPath,
        payload: {
          conversationId: '1bbc6037-b326-4bfe',
          workspacePaths: [repoDir],
          toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'src', 'core', 'engine.ts') } },
        },
      });
      assert.equal(agyAllowed.decision, 'allow');

      // 4. Reverse direction: Claude locks file -> Antigravity PreToolUse DENIES
      store.acquireLocks({
        repoKey: repo.repoKey,
        repoRoot: repo.repoRoot,
        sessionId: 'cc-a1b2c3d4',
        paths: ['README.md'],
      });
      const agyBlocked = evaluateHook({
        engine: 'antigravity',
        event: 'PreToolUse',
        dbPath,
        payload: {
          conversationId: '1bbc6037-b326-4bfe',
          workspacePaths: [repoDir],
          toolCall: { name: 'write_file', args: { Path: path.join(repoDir, 'README.md') } },
        },
      });
      assert.equal(agyBlocked.decision, 'deny');

      // 5. Mid-turn PostToolUse & Stop wakeup + guaranteed loop prevention
      store.sendMessage({
        repoPath: repoDir,
        fromSessionId: 'agy-1bbc6037',
        to: 'cc-a1b2c3d4',
        type: 'STATUS',
        summary: 'Só um aviso',
      });
      assert.deepEqual(evaluateHook({
        engine: 'claude',
        event: 'Stop',
        dbPath,
        payload: { session_id: 'a1b2c3d4-9999-0000', cwd: repoDir },
      }), {}, 'aviso de situação não segura a vez');
      store.sendMessage({
        repoPath: repoDir,
        fromSessionId: 'agy-1bbc6037',
        to: 'cc-a1b2c3d4',
        type: 'QUESTION',
        summary: 'Check edge case in engine.ts',
      });
      const ccStop1 = evaluateHook({
        engine: 'claude',
        event: 'Stop',
        dbPath,
        payload: { session_id: 'a1b2c3d4-9999-0000', cwd: repoDir },
      });
      assert.equal(ccStop1.decision, 'block');
      assert.ok(ccStop1.reason.includes('Check edge case in engine.ts'));

      // Second Stop immediately returns {} (no infinite loop!)
      const ccStop2 = evaluateHook({
        engine: 'claude',
        event: 'Stop',
        dbPath,
        payload: { session_id: 'a1b2c3d4-9999-0000', cwd: repoDir },
      });
      assert.deepEqual(ccStop2, {});

      // Antigravity Stop continue + loop prevention
      store.sendMessage({
        repoPath: repoDir,
        fromSessionId: 'cc-a1b2c3d4',
        to: 'agy-1bbc6037',
        type: 'REVIEW_REQ',
        summary: 'Review PR patch',
      });
      const agyStop1 = evaluateHook({
        engine: 'antigravity',
        event: 'Stop',
        dbPath,
        payload: { conversationId: '1bbc6037-b326-4bfe', workspacePaths: [repoDir] },
      });
      assert.equal(agyStop1.decision, 'continue');
      const agyStop2 = evaluateHook({
        engine: 'antigravity',
        event: 'Stop',
        dbPath,
        payload: { conversationId: '1bbc6037-b326-4bfe', workspacePaths: [repoDir] },
      });
      assert.deepEqual(agyStop2, {});
    } finally {
      store.close();
    }

    // 6. Real subprocess fast-path benchmark (including spaces & accented path in BRIDGE_BIN!)
    // Best of 3: the assertion is about the fast path, not about load from parallel test files.
    let elapsed = Infinity;
    for (let attempt = 0; attempt < 3 && elapsed >= 400; attempt++) {
      const t0 = Date.now();
      const out = execFileSync(process.execPath, [BRIDGE_BIN, 'hook', '--engine', 'antigravity', '--event', 'PreInvocation'], {
        env: { ...process.env, AGY_CLAUDE_BRIDGE_HOME: tmpHome },
        input: JSON.stringify({ conversationId: '1bbc6037-b326-4bfe', workspacePaths: [repoDir], invocationNum: 3 }),
        encoding: 'utf8',
      });
      elapsed = Math.min(elapsed, Date.now() - t0);
      assert.deepEqual(JSON.parse(out.trim()), {});
    }
    assert.ok(elapsed < 400, `Expected fast idle hook subprocess, best of 3 took ${elapsed}ms`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('installer --repo and --global (isolated home) preserve existing configs, pass doctor, and uninstall cleanly', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-inst-repo-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-inst-home-'));
  fs.mkdirSync(path.join(tmpRepo, '.git', 'info'), { recursive: true });

  try {
    // Seed existing MCP server & Claude setting to verify non-destructive merge
    fs.writeFileSync(path.join(tmpRepo, '.mcp.json'), JSON.stringify({ mcpServers: { existing: { command: 'echo' } } }));
    fs.mkdirSync(path.join(tmpRepo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'] } }));
    fs.writeFileSync(path.join(tmpRepo, 'CLAUDE.md'), '# My Project\n\nExisting rules.\n');

    installRepo(tmpRepo);
    const docRepo = runDoctor({ repoPath: tmpRepo });
    assert.equal(docRepo.ok, true, JSON.stringify(docRepo.checks));

    const mergedMcp = JSON.parse(fs.readFileSync(path.join(tmpRepo, '.mcp.json'), 'utf8'));
    assert.ok(mergedMcp.mcpServers.existing);
    assert.ok(mergedMcp.mcpServers['agy-claude-bridge']);

    const mergedSettings = JSON.parse(fs.readFileSync(path.join(tmpRepo, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(mergedSettings.permissions.allow, ['Read']);

    // Idempotent re-install does not duplicate CLAUDE.md block or hooks
    installRepo(tmpRepo);
    const md = fs.readFileSync(path.join(tmpRepo, 'CLAUDE.md'), 'utf8');
    assert.equal(md.match(/BEGIN AGY-CLAUDE-BRIDGE/g).length, 1);
    assert.ok(md.includes('Existing rules.'));

    uninstallRepo(tmpRepo);
    assert.equal(fs.existsSync(path.join(tmpRepo, '.agents', 'plugins', 'agy-claude-bridge')), false);
    assert.equal(fs.readFileSync(path.join(tmpRepo, 'CLAUDE.md'), 'utf8').includes('BEGIN AGY-CLAUDE-BRIDGE'), false);

    // Global install into isolated temp home
    installGlobal({ homeDir: tmpHome });
    const docGlobal = runDoctor({ homeDir: tmpHome, checkGlobal: true });
    assert.equal(docGlobal.ok, true, JSON.stringify(docGlobal.checks));
    uninstallGlobal({ homeDir: tmpHome });
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-claude-bridge')), false);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
