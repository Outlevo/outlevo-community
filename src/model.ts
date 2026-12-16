import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFile } from 'node:child_process';
import Anthropic from '@anthropic-ai/sdk';
import type { Config } from './config.js';
import { type Db, logEvent, one, run } from './db.js';

export type JsonRequest = { name: string; system: string; user: string; schema: Record<string, unknown>; effort?: 'low' | 'medium' | 'high' };
export interface Model {
  json<T>(req: JsonRequest): Promise<T>;
  /** Same, but the model may search the web first. Not every provider can. */
  searchJson?<T>(req: JsonRequest & { maxSearches: number }): Promise<T>;
}

export class BudgetExhausted extends Error { constructor(limit: number) { super(`The daily limit of ${limit} model calls is used up`); } }
export class ModelRefused extends Error {}

const WITH_DEFAULT_FALLBACK = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-sonnet-5-5']);

/** The end of the bracket opened at `start`, skipping brackets inside strings. */
function closingOf(text: string, start: number) {
  let depth = 0; let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; }
    else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return i;
  }
  return -1;
}
/** A search answers in prose around its JSON, and the prose can hold brackets of its own, so the answer is the largest piece that parses. */
export const parseJson = <T>(text: string): T => {
  let best: { size: number; value: T } | null = null;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' && text[i] !== '[') continue;
    const end = closingOf(text, i);
    if (end < 0) continue;
    try {
      const value = JSON.parse(text.slice(i, end + 1)) as T;
      if (!best || end + 1 - i > best.size) best = { size: end + 1 - i, value };
      i = end;
    } catch { /* prose in brackets: keep looking inside it */ }
  }
  if (!best) throw new NotJson('The model did not answer in JSON');
  return best.value;
};
class NotJson extends Error {}

export class AnthropicModel implements Model {
  constructor(private name: string, private client = new Anthropic()) {}

  async json<T>(r: JsonRequest): Promise<T> {
    const res = await this.client.beta.messages.create({
      model: this.name, max_tokens: 16000, system: r.system, messages: [{ role: 'user', content: r.user }],
      output_config: { effort: r.effort ?? 'medium', format: { type: 'json_schema', schema: r.schema } },
      ...(WITH_DEFAULT_FALLBACK.has(this.name) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    });
    if (res.stop_reason === 'refusal') throw new ModelRefused(`The model declined ${r.name}`);
    if (res.stop_reason === 'max_tokens') throw new Error(`The answer to ${r.name} was cut off`);
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    return JSON.parse(text) as T;
  }

  async searchJson<T>(r: JsonRequest & { maxSearches: number }): Promise<T> {
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: `${r.user}\n\nFinish with only a JSON object matching this schema:\n${JSON.stringify(r.schema)}` }];
    for (let turn = 0; turn < 5; turn++) {
      const res = await this.client.messages.create({
        model: this.name, max_tokens: 16000, system: r.system, messages,
        tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: r.maxSearches }],
      });
      if (res.stop_reason === 'refusal') throw new ModelRefused(`The model declined ${r.name}`);
      if (res.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: res.content }); continue; }
      try { return parseJson<T>(res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')); }
      catch (e) {
        // The searching is paid for by now: ask for the answer rather than lose it.
        if (!(e instanceof NotJson)) throw e;
        messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'Answer now with only the JSON object, and nothing else.' });
      }
    }
    throw new Error(`The search for ${r.name} did not finish`);
  }
}

/** The command the local provider runs: the name its maker gives it. */
const LOCAL_CLI = 'claude';

/**
 * Through the model maker's local command-line tool, on a Claude subscription. No project setup reaches the model: it runs
 * in an empty folder of its own. Plain answers get no tools at all; a search gets the web search tool and nothing else.
 */
export class LocalCliModel implements Model {
  constructor(private name: string, private exec: typeof execFile = execFile) {}
  private ask<T>(r: JsonRequest, tools: string[], maxTurns?: number): Promise<T> {
    const prompt = `${r.user}\n\nAnswer with only a JSON object matching this schema:\n${JSON.stringify(r.schema)}`;
    const toolArgs = tools.length ? ['--tools', tools.join(','), '--allowedTools', tools.join(',')] : ['--tools', ''];
    return new Promise((resolve, reject) => {
      // An empty folder of its own: the tool reads settings and MCP servers from where it runs, and a shared /tmp is open to anyone on the machine.
      const cwd = mkdtempSync(join(tmpdir(), 'outlevo-model-'));
      const child = this.exec(LOCAL_CLI, ['-p', '--output-format', 'json', '--model', this.name, ...toolArgs, ...(maxTurns ? ['--max-turns', String(maxTurns)] : []), '--system-prompt', r.system],
        { maxBuffer: 20_000_000, timeout: 600_000, cwd }, (err, stdout) => {
          rmSync(cwd, { recursive: true, force: true });
          if (err) return reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'Claude Code was not found. Install it (npm i -g @anthropic-ai/claude-code) and sign in with claude, or choose another model.provider' : `The local model tool failed: ${err.message}`));
          try {
            const outer = JSON.parse(String(stdout)) as { result?: string; is_error?: boolean };
            if (outer.is_error || !outer.result) return reject(new Error(`The local model tool failed: ${outer.result ?? 'no result'}`));
            resolve(parseJson<T>(outer.result));
          } catch (e) { reject(e as Error); }
        });
      child.stdin?.end(prompt);
    });
  }
  json<T>(r: JsonRequest): Promise<T> { return this.ask<T>(r, []); }
  /** Finding companies on the subscription too: the web search tool only, and a turn limit in place of the API's search count. */
  searchJson<T>(r: JsonRequest & { maxSearches: number }): Promise<T> {
    return this.ask<T>({ ...r, user: `${r.user}\n\nUse at most ${r.maxSearches} web searches.` }, ['WebSearch'], r.maxSearches + 3);
  }
}

/** The command the Codex provider runs: the name its maker gives it. */
const CODEX_CLI = 'codex';

/**
 * Through OpenAI's Codex command-line tool, on a ChatGPT subscription. Read-only sandbox, no web search, and no project setup:
 * it runs in an empty folder of its own. It has no system-prompt flag, so the instructions go first in the prompt, which is read from stdin.
 */
export class CodexCliModel implements Model {
  constructor(private name: string, private exec: typeof execFile = execFile) {}
  json<T>(r: JsonRequest): Promise<T> {
    const prompt = `Instructions:\n${r.system}\n\nTask:\n${r.user}\n\nAnswer with only a JSON object matching this schema:\n${JSON.stringify(r.schema)}`;
    return new Promise((resolve, reject) => {
      const cwd = mkdtempSync(join(tmpdir(), 'outlevo-model-'));
      const answerFile = join(cwd, 'answer.txt');
      const done = (fn: () => void) => { rmSync(cwd, { recursive: true, force: true }); fn(); };
      // `-` makes the tool read the prompt from stdin, so it never shows in the process list.
      // a Claude model name (the default) means: the plan's own default model
      const model = this.name && !this.name.startsWith('claude') ? ['-m', this.name] : [];
      const child = this.exec(CODEX_CLI, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', ...model, '--output-last-message', answerFile, '-'],
        { maxBuffer: 20_000_000, timeout: 300_000, cwd }, (err, stdout) => {
          let text = '';
          try { text = readFileSync(answerFile, 'utf8'); } catch { text = String(stdout ?? ''); }
          done(() => {
            if (err) return reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? `The Codex tool was not found. Install it (npm i -g @openai/codex) and sign in with codex login, or choose another model.provider` : `The Codex tool failed: ${err.message}`));
            try { resolve(parseJson<T>(text)); } catch (e) { reject(e as Error); }
          });
        });
      child.stdin?.end(prompt);
    });
  }
}

export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
export function bumpUsage(db: Db, kind: string, at: Date) {
  run(db, 'insert into usage (day, kind, count) values (?, ?, 1) on conflict (day, kind) do update set count = count + 1', dayOf(at), kind);
}
export const usageToday = (db: Db, kind: string, at: Date) => one<{ count: number }>(db, 'select count from usage where day = ? and kind = ?', dayOf(at), kind)?.count ?? 0;

/** Counts every call, and stops at the day's limit if you set one (model.max_calls_per_day). */
export function metered(inner: Model, db: Db, limit: number, now: () => Date = () => new Date()): Model {
  const charge = (name: string) => {
    if (limit > 0 && usageToday(db, 'model_call', now()) >= limit) throw new BudgetExhausted(limit);
    bumpUsage(db, 'model_call', now());
    logEvent(db, now(), 'model.call', { name });
  };
  return {
    json: async (r) => { charge(r.name); return inner.json(r); },
    ...(inner.searchJson ? { searchJson: async (r: any) => { charge(r.name); return inner.searchJson!(r); } } : {}),
  } as Model;
}

/** Whether a command is on the PATH (with Windows' extensions). */
export function onPath(cmd: string, env = process.env): boolean {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').concat('') : [''];
  return (env.PATH ?? '').split(delimiter).some((d) => d && exts.some((x) => existsSync(join(d, cmd + x))));
}

/**
 * provider 'auto' (the default): your API key if one is set, else the Claude subscription through Claude Code, else the
 * ChatGPT subscription through Codex. So a fresh install runs on the plan you already pay for, with no key to make.
 */
export function resolveProvider(c: Config, env = process.env, has: (cmd: string) => boolean = (cmd) => onPath(cmd, env)): 'anthropic' | 'local-cli' | 'codex-cli' {
  if (c.model.provider !== 'auto') return c.model.provider;
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return 'anthropic';
  if (has(LOCAL_CLI)) return 'local-cli';
  if (has(CODEX_CLI)) return 'codex-cli';
  return 'anthropic';
}

export function makeModel(c: Config, db: Db): Model {
  const provider = resolveProvider(c);
  const inner = provider === 'local-cli' ? new LocalCliModel(c.model.name) : provider === 'codex-cli' ? new CodexCliModel(c.model.name) : new AnthropicModel(c.model.name);
  return metered(inner, db, c.model.max_calls_per_day);
}
