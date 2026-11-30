#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  AgentUsageStats,
  normalizeTokenUsage,
  parseCliStructuredOutput,
  sumTokenUsage,
} from '../server/usage-stats.mjs';
import { runCliPrompt } from '../server/agent-cli.mjs';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tabloom-usage-test-'));

test.after(() => {
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('normalizeTokenUsage supports Codex, OpenAI, Claude and Ollama shapes cleanly', () => {
  assert.equal(normalizeTokenUsage(null), null);
  assert.equal(normalizeTokenUsage({}), null);

  const codex = normalizeTokenUsage({
    input_tokens: 17069,
    cache_creation_input_tokens: 0,
    cached_input_tokens: 8192,
    output_tokens: 42,
    reasoning_output_tokens: 5,
  });
  assert.deepEqual(codex, {
    inputTokens: 17069,
    cachedInputTokens: 8192,
    cacheCreationInputTokens: 0,
    outputTokens: 42,
    reasoningOutputTokens: 5,
    totalTokens: 17111,
  });

  const openai = normalizeTokenUsage({
    prompt_tokens: 1200,
    completion_tokens: 80,
    total_tokens: 1280,
    prompt_tokens_details: { cached_tokens: 300 },
    completion_tokens_details: { reasoning_tokens: 20 },
  });
  assert.deepEqual(openai, {
    inputTokens: 1200,
    cachedInputTokens: 300,
    cacheCreationInputTokens: 0,
    outputTokens: 80,
    reasoningOutputTokens: 20,
    totalTokens: 1280,
  });

  const ollama = normalizeTokenUsage({ prompt_eval_count: 512, eval_count: 64 });
  assert.deepEqual(ollama, {
    inputTokens: 512,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 64,
    reasoningOutputTokens: 0,
    totalTokens: 576,
  });

  const summed = sumTokenUsage(codex, ollama);
  assert.equal(summed.totalTokens, 17111 + 576);
  assert.equal(summed.inputTokens, 17069 + 512);
  assert.equal(summed.outputTokens, 42 + 64);
});

test('parseCliStructuredOutput parses multi-turn JSONL and falls back cleanly on plain text', () => {
  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 10 } }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: '{"groups":[]}' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 25 } }),
  ].join('\n');

  const parsed = parseCliStructuredOutput(jsonl, 'codex');
  assert.equal(parsed.matched, true);
  assert.equal(parsed.turns, 2);
  assert.equal(parsed.text, '{"groups":[]}');
  assert.equal(parsed.usage.inputTokens, 1500);
  assert.equal(parsed.usage.cachedInputTokens, 600);
  assert.equal(parsed.usage.outputTokens, 35);
  assert.equal(parsed.usage.totalTokens, 1535);

  const claudeOut = JSON.stringify({
    type: 'result',
    result: '{"groups":[{"name":"Dev","tabIds":[1]}]}',
    num_turns: 1,
    usage: { input_tokens: 900, cache_read_input_tokens: 100, output_tokens: 30 },
  });
  const claudeParsed = parseCliStructuredOutput(claudeOut, 'claude');
  assert.equal(claudeParsed.matched, true);
  assert.equal(claudeParsed.text, '{"groups":[{"name":"Dev","tabIds":[1]}]}');
  assert.equal(claudeParsed.usage.totalTokens, 930);

  const plain = parseCliStructuredOutput('{"groups":[]}', 'codex');
  assert.equal(plain.matched, false);
  assert.equal(plain.usage, null);
  assert.equal(plain.text, '{"groups":[]}');
});

test('runCliPrompt reads both -o output file and --json token usage from CLI stub', async () => {
  const stub = path.join(tempRoot, 'mock-codex.mjs');
  writeFileSync(stub, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
if (outIdx >= 0 && args[outIdx + 1]) writeFileSync(args[outIdx + 1], 'FINAL_FROM_OUTFILE', 'utf8');
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'turn.started' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'FROM_JSONL' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 321, cached_input_tokens: 100, output_tokens: 45 } }));
});
`, 'utf8');
  chmodSync(stub, 0o755);

  const metaRes = await runCliPrompt('hello', { cliId: 'codex', command: stub, model: 'gpt-5-mini', includeMeta: true });
  assert.equal(metaRes.text, 'FINAL_FROM_OUTFILE');
  assert.equal(metaRes.usage.totalTokens, 366);
  assert.equal(metaRes.usage.cachedInputTokens, 100);

  const plainRes = await runCliPrompt('hello', { cliId: 'codex', command: stub, model: 'gpt-5-mini' });
  assert.equal(plainRes, 'FINAL_FROM_OUTFILE');
});

test('AgentUsageStats persists organize runs, separates cache-only hits from token spend, and resets cleanly', () => {
  const statsFile = path.join(tempRoot, 'agent-stats.json');
  const s1 = new AgentUsageStats({ file: statsFile });
  s1.recordOrganizeRun({
    source: 'ai',
    backend: 'cli:codex',
    model: 'gpt-5-mini',
    tabs: 12,
    cacheHits: 0,
    cacheMisses: 12,
    agentCalls: 1,
    usageReportedCalls: 1,
    usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 200 },
  });
  s1.recordOrganizeRun({
    source: 'ai',
    backend: 'cli:codex',
    model: 'gpt-5-mini',
    tabs: 12,
    cacheHits: 12,
    cacheMisses: 0,
    agentCalls: 0,
    usageReportedCalls: 0,
    usage: null,
  });
  s1.recordSuggestCall({
    kind: 'whitelist-suggest',
    backend: 'cli:codex',
    model: 'gpt-5-mini',
    usage: { input_tokens: 800, cached_input_tokens: 0, output_tokens: 50 },
  });

  const s2 = new AgentUsageStats({ file: statsFile });
  const snap = s2.summary();
  assert.equal(snap.organizeRuns, 2);
  assert.equal(snap.aiOrganizeRuns, 1);
  assert.equal(snap.cacheOnlyRuns, 1);
  assert.equal(snap.agentCalls, 2);
  assert.equal(snap.ruleSuggestCalls, 1);
  assert.equal(snap.usageReportedCalls, 2);
  assert.equal(snap.tokens.inputTokens, 4800);
  assert.equal(snap.tokens.cachedInputTokens, 1000);
  assert.equal(snap.tokens.outputTokens, 250);
  assert.equal(snap.tokens.totalTokens, 5050);
  assert.equal(snap.byBackend['cli:codex (gpt-5-mini)'].calls, 2);

  const cleared = s2.reset();
  assert.equal(cleared.organizeRuns, 0);
  assert.equal(cleared.agentCalls, 0);
  assert.equal(cleared.tokens.totalTokens, 0);
});

test('ui.js analysisSummary and renderAgentUsageBox format counts & tokens without undefined', () => {
  const uiSrc = readFileSync(new URL('../extension/ui.js', import.meta.url), 'utf8');
  const start = uiSrc.indexOf('const AUTO_DELAY_OPTIONS =');
  const end = uiSrc.indexOf('/* 统一描边图标系统', start);
  const ctx = vm.createContext({
    Option: class {},
    escapeHtml: s => String(s),
    getUiLang: () => 'zh',
  });
  vm.runInContext(uiSrc.slice(start, end), ctx);
  const fnStart = uiSrc.indexOf('function renderAgentUsageBox(');
  const fnEnd = uiSrc.indexOf('async function initUpdateCard(', fnStart);
  vm.runInContext(uiSrc.slice(fnStart, fnEnd), ctx);

  const summaryAi = ctx.analysisSummary({
    source: 'ai',
    agentCalls: 1,
    usage: { totalTokens: 17111 },
    cache: { hits: 2, misses: 3 },
  });
  assert.match(summaryAi, /调用 Agent 1 次（17\.1k token）/);

  const summaryCached = ctx.analysisSummary({
    source: 'ai',
    agentCalls: 0,
    usage: null,
    cache: { hits: 5, misses: 0 },
  });
  assert.match(summaryCached, /0 token（全缓存命中）/);

  const els = {
    runsEl: { textContent: '' },
    tokensEl: { textContent: '' },
    wrapRunsEl: { title: '' },
    wrapTokensEl: { title: '' },
    topPreviewEl: { textContent: '', title: '' },
    heroPreviewEl: { textContent: '', title: '' },
    gridEl: { innerHTML: '' },
    subEl: { textContent: '' },
    resetBtn: { disabled: false },
  };
  ctx.renderAgentUsageBox({
    organizeRuns: 3,
    aiOrganizeRuns: 2,
    cacheOnlyRuns: 1,
    agentCalls: 2,
    usageReportedCalls: 2,
    tokens: { inputTokens: 17000, cachedInputTokens: 8000, outputTokens: 180, totalTokens: 17180 },
    lastRun: { at: Date.now(), source: 'ai', backend: 'cli:codex', model: 'gpt-5-mini', agentCalls: 1, usage: { totalTokens: 9000 } },
  }, els);
  assert.equal(els.runsEl.textContent, '3');
  assert.equal(els.tokensEl.textContent, '17.2k');
  assert.equal(els.topPreviewEl.textContent, '3 次 · 17.2k token');
  assert.equal(els.heroPreviewEl.textContent, 'Agent 整理 3 次（AI 2 / 缓存 1）· 累计 17.2k token');
  assert.match(els.gridEl.innerHTML, /17,180/);
  assert.match(els.subEl.textContent, /9,000 token/);
  assert.equal(els.resetBtn.disabled, false);
});
