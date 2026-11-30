import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const toNonNegInt = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/**
 * Normalize token usage objects across CLI JSONL (`codex`), Claude JSON (`usage`),
 * OpenAI chat completions, and Ollama `/api/chat`.
 * Returns `null` when no known token count fields are present.
 */
export function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hasAny =
    raw.input_tokens != null ||
    raw.prompt_tokens != null ||
    raw.prompt_eval_count != null ||
    raw.inputTokens != null ||
    raw.output_tokens != null ||
    raw.completion_tokens != null ||
    raw.eval_count != null ||
    raw.outputTokens != null ||
    raw.total_tokens != null ||
    raw.totalTokens != null;
  if (!hasAny) return null;

  const inputTokens = toNonNegInt(
    raw.input_tokens ?? raw.prompt_tokens ?? raw.prompt_eval_count ?? raw.inputTokens,
  );
  const cachedInputTokens = toNonNegInt(
    raw.cached_input_tokens ??
      raw.cache_read_input_tokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      raw.cachedInputTokens,
  );
  const cacheCreationInputTokens = toNonNegInt(
    raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens,
  );
  const outputTokens = toNonNegInt(
    raw.output_tokens ?? raw.completion_tokens ?? raw.eval_count ?? raw.outputTokens,
  );
  const reasoningOutputTokens = toNonNegInt(
    raw.reasoning_output_tokens ??
      raw.completion_tokens_details?.reasoning_tokens ??
      raw.reasoningOutputTokens,
  );
  const explicitTotal = toNonNegInt(raw.total_tokens ?? raw.totalTokens);
  const summedTotal = inputTokens + outputTokens;
  const totalTokens = explicitTotal > 0 ? Math.max(explicitTotal, summedTotal) : summedTotal;

  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

export function sumTokenUsage(...usages) {
  const valid = usages.map(normalizeTokenUsage).filter(Boolean);
  if (!valid.length) return null;
  return valid.reduce(
    (acc, u) => ({
      inputTokens: acc.inputTokens + u.inputTokens,
      cachedInputTokens: acc.cachedInputTokens + u.cachedInputTokens,
      cacheCreationInputTokens: acc.cacheCreationInputTokens + u.cacheCreationInputTokens,
      outputTokens: acc.outputTokens + u.outputTokens,
      reasoningOutputTokens: acc.reasoningOutputTokens + u.reasoningOutputTokens,
      totalTokens: acc.totalTokens + u.totalTokens,
    }),
    {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
  );
}

/**
 * Parse stdout emitted by `--json` (`codex` JSONL) or `--output-format json` (`claude`).
 * Safely falls back (`matched: false`) when output is plain text (e.g. mocks or older CLIs).
 */
export function parseCliStructuredOutput(stdout, cliId) {
  const raw = String(stdout || '').trim();
  if (!raw) return { matched: false, text: '', usage: null, turns: 0 };

  if (cliId === 'claude') {
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const resultItem = [...items].reverse().find(x => x && typeof x === 'object' && ('result' in x || x.type === 'result'));
      if (resultItem) {
        return {
          matched: true,
          text: typeof resultItem.result === 'string' ? resultItem.result.trim() : '',
          usage: normalizeTokenUsage(resultItem.usage),
          turns: Math.max(1, toNonNegInt(resultItem.num_turns) || 1),
        };
      }
    } catch { /* fall through to plain text */ }
    return { matched: false, text: raw, usage: null, turns: 0 };
  }

  let matched = false;
  let lastText = '';
  let turns = 0;
  const turnUsages = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') continue;
    matched = true;
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
      lastText = ev.item.text.trim();
    } else if (ev.type === 'turn.completed') {
      turns += 1;
      const u = normalizeTokenUsage(ev.usage);
      if (u) turnUsages.push(u);
    }
  }

  return {
    matched,
    text: matched ? lastText : raw,
    usage: sumTokenUsage(...turnUsages),
    turns,
  };
}

function emptyState(now = new Date().toISOString()) {
  return {
    version: 1,
    since: now,
    updatedAt: now,
    organizeRuns: 0,
    aiOrganizeRuns: 0,
    cacheOnlyRuns: 0,
    heuristicRuns: 0,
    agentCalls: 0,
    ruleSuggestCalls: 0,
    usageReportedCalls: 0,
    tokens: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    lastRun: null,
    byBackend: {},
  };
}

export class AgentUsageStats {
  constructor({ file = null } = {}) {
    this.file = file;
    this.state = emptyState();
    this._loaded = false;
  }

  _loadSync() {
    if (this._loaded) return;
    this._loaded = true;
    if (!this.file || !existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      const base = emptyState(parsed.since || new Date().toISOString());
      this.state = {
        ...base,
        ...parsed,
        tokens: { ...base.tokens, ...(parsed.tokens || {}) },
        byBackend: parsed.byBackend && typeof parsed.byBackend === 'object' ? parsed.byBackend : {},
      };
    } catch { /* ignore corrupt stats file */ }
  }

  _saveSync() {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.file);
    } catch { /* ignore read-only fs in tests */ }
  }

  _accumulateUsage({ backendKey, calls = 0, reportedCalls = 0, usage = null }) {
    const cleanCalls = Math.max(0, toNonNegInt(calls));
    const norm = normalizeTokenUsage(usage);
    const repCalls = Math.max(0, toNonNegInt(reportedCalls) || (norm ? cleanCalls : 0));
    this.state.agentCalls += cleanCalls;
    this.state.usageReportedCalls += repCalls;
    if (norm) {
      this.state.tokens.inputTokens += norm.inputTokens;
      this.state.tokens.cachedInputTokens += norm.cachedInputTokens;
      this.state.tokens.cacheCreationInputTokens += norm.cacheCreationInputTokens;
      this.state.tokens.outputTokens += norm.outputTokens;
      this.state.tokens.reasoningOutputTokens += norm.reasoningOutputTokens;
      this.state.tokens.totalTokens += norm.totalTokens;
    }
    if (backendKey && (cleanCalls > 0 || norm)) {
      const cur = this.state.byBackend[backendKey] || {
        calls: 0,
        usageReportedCalls: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };
      cur.calls += cleanCalls;
      cur.usageReportedCalls += repCalls;
      if (norm) {
        cur.inputTokens += norm.inputTokens;
        cur.cachedInputTokens += norm.cachedInputTokens;
        cur.outputTokens += norm.outputTokens;
        cur.totalTokens += norm.totalTokens;
      }
      this.state.byBackend[backendKey] = cur;
    }
  }

  recordOrganizeRun({
    source = 'heuristic',
    backend = null,
    model = null,
    tabs = 0,
    cacheHits = 0,
    cacheMisses = 0,
    agentCalls = 0,
    usageReportedCalls = 0,
    usage = null,
  } = {}) {
    this._loadSync();
    const now = new Date().toISOString();
    const norm = normalizeTokenUsage(usage);
    const cleanCalls = toNonNegInt(agentCalls);
    this.state.organizeRuns += 1;
    if (cleanCalls > 0) this.state.aiOrganizeRuns += 1;
    else if (source === 'ai' && toNonNegInt(cacheHits) > 0 && toNonNegInt(cacheMisses) === 0) {
      this.state.cacheOnlyRuns += 1;
    } else if (source !== 'ai') {
      this.state.heuristicRuns += 1;
    }
    const backendKey = backend ? (model && !String(backend).includes(model) ? `${backend} (${model})` : backend) : null;
    this._accumulateUsage({ backendKey, calls: cleanCalls, reportedCalls: usageReportedCalls, usage: norm });
    this.state.updatedAt = now;
    this.state.lastRun = {
      at: now,
      kind: 'organize',
      source,
      backend,
      model,
      tabs: toNonNegInt(tabs),
      cacheHits: toNonNegInt(cacheHits),
      cacheMisses: toNonNegInt(cacheMisses),
      agentCalls: cleanCalls,
      usage: norm,
    };
    this._saveSync();
    return this.summary();
  }

  recordSuggestCall({ kind = 'suggest', backend = null, model = null, usage = null } = {}) {
    this._loadSync();
    const now = new Date().toISOString();
    const norm = normalizeTokenUsage(usage);
    this.state.ruleSuggestCalls += 1;
    const backendKey = backend ? (model && !String(backend).includes(model) ? `${backend} (${model})` : backend) : null;
    this._accumulateUsage({ backendKey, calls: 1, reportedCalls: norm ? 1 : 0, usage: norm });
    this.state.updatedAt = now;
    this.state.lastRun = {
      at: now,
      kind,
      source: 'ai',
      backend,
      model,
      tabs: 0,
      cacheHits: 0,
      cacheMisses: 0,
      agentCalls: 1,
      usage: norm,
    };
    this._saveSync();
    return this.summary();
  }

  reset() {
    this._loaded = true;
    this.state = emptyState();
    this._saveSync();
    return this.summary();
  }

  summary() {
    this._loadSync();
    return JSON.parse(JSON.stringify(this.state));
  }
}
