import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { DEFAULTS, loadConfig, loadSecrets, saveConfig, saveSecret, setPath } from '../src/config.js';
import { normalizeDomain, parseCsv } from '../src/csv.js';
import { one } from '../src/db.js';
import { cycle } from '../src/loop.js';
import { AnthropicModel, BudgetExhausted, CodexCliModel, LocalCliModel, metered, ModelRefused, parseJson, resolveProvider, usageToday } from '../src/model.js';
import { addCompany, addressFits } from '../src/pipeline.js';
import { cloudOf, cloudUrlOk } from '../src/cloud.js';
import { suppress } from '../src/compliance.js';
import { testApp } from './helpers.js';

describe('csv', () => {
  it('reads quotes, commas, CRLF and a BOM', () => {
    expect(parseCsv('﻿Name,Domain\r\n"Acme, Inc","a""b.com"\r\n\r\nX,y.com')).toEqual([{ name: 'Acme, Inc', domain: 'a"b.com' }, { name: 'X', domain: 'y.com' }]);
  });
  it('normalizes domains and refuses what is not one', () => {
    expect(normalizeDomain('https://www.Acme.com/about?x=1')).toBe('acme.com');
    expect(normalizeDomain('not a domain')).toBeNull();
    expect(normalizeDomain('localhost')).toBeNull();
  });
});

describe('config', () => {
  const home = () => mkdtempSync(join(tmpdir(), 'outlevo-cfg-'));
  it('keeps types and refuses unknown settings', () => {
    const c = structuredClone(DEFAULTS);
    setPath(c, 'limits.max_per_day', '20'); setPath(c, 'smtp.secure', 'false'); setPath(c, 'do_not_contact', '["a.com"]');
    expect([c.limits.max_per_day, c.smtp.secure, c.do_not_contact]).toEqual([20, false, ['a.com']]);
    expect(() => setPath(c, 'limits.nope', '1')).toThrow(/Unknown/);
    expect(() => setPath(c, 'nope.x', '1')).toThrow(/Unknown/);
  });
  it('refuses a date that does not exist', () => {
    const c = structuredClone(DEFAULTS);
    expect(() => setPath(c, 'warmup_start', '2026-02-31')).toThrow(/warmup_start/);
    expect(() => setPath(c, 'warmup_start', '2026-1101')).toThrow(/warmup_start/);
    expect(setPath(c, 'warmup_start', '2026-11-01').warmup_start).toBe('2026-11-01');
  });
  it('fills new defaults into an older file', () => {
    const h = home(); saveConfig({ ...structuredClone(DEFAULTS), website: 'https://x.com' }, h);
    expect(loadConfig(h).website).toBe('https://x.com');
    expect(loadConfig(h).limits.send_hours).toEqual([9, 17]);
  });
  it('stores secrets in a private file, and the environment wins', () => {
    const h = home(); saveSecret('outlevo_key', 'file-key', h);
    expect(statSync(join(h, 'secrets.json')).mode & 0o777).toBe(0o600);
    expect(loadSecrets(h, {}).outlevo_key).toBe('file-key');
    expect(loadSecrets(h, { OUTLEVO_KEY: 'env-key' }).outlevo_key).toBe('env-key');
  });
});

describe('model', () => {
  it('stops at the daily limit and logs each call', async () => {
    const a = testApp(); let calls = 0;
    const m = metered({ json: async <T,>() => { calls++; return {} as T; } }, a.db, 2, a.now);
    const r = { name: 'x', system: '', user: '', schema: {} };
    await m.json(r); await m.json(r);
    await expect(m.json(r)).rejects.toBeInstanceOf(BudgetExhausted);
    expect(calls).toBe(2);
    expect(one<any>(a.db, "select count(*) as n from events where kind = 'model.call'").n).toBe(2);
  });
  it('resets the limit the next day', async () => {
    const a = testApp();
    const m = metered({ json: async <T,>() => ({} as T) }, a.db, 1, a.now);
    const r = { name: 'x', system: '', user: '', schema: {} };
    await m.json(r);
    a.clock.now = new Date(a.clock.now.getTime() + 86_400_000);
    await expect(m.json(r)).resolves.toEqual({});
  });
  it('finds JSON in text around it', () => { expect(parseJson('Here you go:\n{"a":1}\nDone')).toEqual({ a: 1 }); expect(() => parseJson('no')).toThrow(); });
  it('runs the local tool with no tools and no prompt on the command line', async () => {
    let args: string[] = []; let stdin = '';
    const exec = ((_c: string, a: string[], _o: unknown, cb: (e: null, out: string) => void) => {
      args = a; setImmediate(() => cb(null, JSON.stringify({ result: '{"ok":true}' })));
      return { stdin: { end: (s: string) => { stdin = s; } } };
    }) as any;
    expect(await new LocalCliModel('m', exec).json({ name: 'x', system: 'sys', user: 'secret question', schema: {} })).toEqual({ ok: true });
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(args.join(' ')).not.toContain('secret question');
    expect(stdin).toContain('secret question');
  });
});

describe('the plan you already pay for', () => {
  const withProvider = (provider: any) => ({ ...DEFAULTS, model: { ...DEFAULTS.model, provider } });
  it('auto takes your key, else Claude Code, else Codex', () => {
    expect(DEFAULTS.model.provider).toBe('auto');
    expect(resolveProvider(DEFAULTS, { ANTHROPIC_API_KEY: 'k' }, () => true)).toBe('anthropic');
    expect(resolveProvider(DEFAULTS, {}, (c) => c === 'claude')).toBe('local-cli');
    expect(resolveProvider(DEFAULTS, {}, (c) => c === 'codex')).toBe('codex-cli');
    expect(resolveProvider(DEFAULTS, {}, () => false)).toBe('anthropic');
  });
  it('a provider you chose stays, key or not', () => {
    expect(resolveProvider(withProvider('codex-cli'), { ANTHROPIC_API_KEY: 'k' }, () => true)).toBe('codex-cli');
  });
  it('a search through Claude Code gets the web search tool and nothing else, with a turn limit', async () => {
    let args: string[] = [];
    const exec = ((_c: string, a: string[], _o: unknown, cb: (e: null, out: string) => void) => {
      args = a; setImmediate(() => cb(null, JSON.stringify({ result: 'Found:\n{"companies":[]}' })));
      return { stdin: { end() {} } };
    }) as any;
    expect(await new LocalCliModel('m', exec).searchJson!({ name: 'x', system: 's', user: 'u', schema: {}, maxSearches: 4 })).toEqual({ companies: [] });
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', 'WebSearch']);
    expect(args.slice(args.indexOf('--allowedTools'), args.indexOf('--allowedTools') + 2)).toEqual(['--allowedTools', 'WebSearch']);
    expect(args.slice(args.indexOf('--max-turns'), args.indexOf('--max-turns') + 2)).toEqual(['--max-turns', '7']);
  });
  it('Codex with the default Claude model name uses the plan\'s own model', async () => {
    let args: string[] = [];
    const exec = ((_c: string, a: string[], _o: unknown, cb: (e: null, out: string) => void) => { args = a; setImmediate(() => cb(null, '{"ok":true}')); return { stdin: { end() {} } }; }) as any;
    await new CodexCliModel('claude-opus-5-5', exec).json({ name: 'x', system: 's', user: 'u', schema: {} });
    expect(args).not.toContain('-m');
  });
});

describe('AnthropicModel', () => {
  const r = { name: 'x', system: 'sys', user: 'hello', schema: { type: 'object' } };
  const client = (answer: any, seen: any[]) => new Anthropic({ apiKey: 'k', maxRetries: 0, fetch: (async (_u: string, init: any) => { seen.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) }); return new Response(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', usage: {}, content: [], ...answer }), { headers: { 'content-type': 'application/json' } }); }) as any });
  it('asks for structured output, with the safety fallback on, and reads the answer', async () => {
    const seen: any[] = [];
    const m = new AnthropicModel('claude-opus-5-5', client({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"a":1}' }] }, seen));
    expect(await m.json(r)).toEqual({ a: 1 });
    const { body, headers } = seen[0];
    expect(body.output_config).toEqual({ effort: 'medium', format: { type: 'json_schema', schema: r.schema } });
    expect(body.fallbacks).toBe('default');
    expect(headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(body.temperature).toBeUndefined();
    expect(body.thinking).toBeUndefined();
  });
  it('leaves the fallback off for another model', async () => {
    const seen: any[] = [];
    await new AnthropicModel('claude-haiku-5-5', client({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] }, seen)).json(r);
    expect(seen[0].body.fallbacks).toBeUndefined();
  });
  it('reports a refusal and a cut-off answer instead of parsing them', async () => {
    await expect(new AnthropicModel('m', client({ stop_reason: 'refusal', content: [] }, [])).json(r)).rejects.toBeInstanceOf(ModelRefused);
    await expect(new AnthropicModel('m', client({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"a"' }] }, [])).json(r)).rejects.toThrow(/cut off/);
  });
  it('keeps going through a paused search, then reads the JSON', async () => {
    const seen: any[] = []; const answers = [{ stop_reason: 'pause_turn', content: [{ type: 'text', text: 'searching' }] }, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Found: {"companies":[]}' }] }];
    const c = new Anthropic({ apiKey: 'k', maxRetries: 0, fetch: (async (_u: string, init: any) => { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', usage: {}, ...answers.shift() }), { headers: { 'content-type': 'application/json' } }); }) as any });
    expect(await new AnthropicModel('claude-opus-5-5', c).searchJson({ ...r, maxSearches: 3 })).toEqual({ companies: [] });
    expect(seen).toHaveLength(2);
    expect(seen[0].tools[0].type).toBe('web_search_20260209');
    expect(seen[1].messages[1].role).toBe('assistant');
  });
});

describe('cycle', () => {
  it('does not stop at one failure, and reports it', async () => {
    const a = testApp();
    addCompany(a, 'n.example', 'manual');
    const held = testApp(); held.config.imap.host = 'imap.example'; let sends = 0;
    const r0 = await cycle(held, { replies: async () => { throw new Error('imap down'); }, send: async () => { sends++; return {}; } });
    expect(sends).toBe(0); // opt-outs arrive there: unread, nobody gets mail this turn
    expect(r0.errors.join()).toMatch(/imap down/);
    const r = await cycle(a, { send: async () => { throw new Error('smtp down'); } });
    expect(r.errors.join()).toMatch(/smtp down/);
    expect(r.errors.join()).toMatch(/research: Define your ICP/);
  });
});

describe('settings and outside addresses', () => {
  it('no setting can reach the prototype of everything', () => {
    for (const p of ['__proto__.polluted', 'constructor.prototype.polluted', 'limits.__proto__.polluted', '__proto__.toString']) expect(() => setPath(structuredClone(DEFAULTS), p, 'x')).toThrow(/Unknown setting/);
    expect(({} as any).polluted).toBeUndefined();
  });
  it('a config file cannot either', () => {
    const home = mkdtempSync(join(tmpdir(), 'cfg-')); writeFileSync(join(home, 'config.json'), '{"__proto__":{"polluted":1},"limits":{"__proto__":{"polluted":1}},"website":"https://a.com"}');
    const c = loadConfig(home);
    expect(c.website).toBe('https://a.com'); expect((c as any).polluted).toBeUndefined(); expect((c.limits as any).polluted).toBeUndefined();
  });
  it('your key only goes to Outlevo over https, or to this machine', () => {
    for (const ok of ['https://api.outlevo.com', 'http://127.0.0.1:8787']) expect(cloudUrlOk(ok)).toBe(true);
    for (const bad of ['http://api.outlevo.com', 'https://outlevo.com.evil.example', 'https://evil.example', 'nonsense']) expect(cloudUrlOk(bad)).toBe(false);
    const a = testApp(); a.secrets.outlevo_key = 'k'; a.config.cloud_url = 'https://evil.example';
    expect(() => cloudOf(a)).toThrow(/not sent/);
  });
  it('an address a provider hands back must be on the company\'s domain and not suppressed', () => {
    const a = testApp(); suppress(a, 'gone@n.com', 'asked to stop');
    expect(addressFits(a, 'dana@n.com', 'n.com')).toBe(true);
    expect(addressFits(a, 'dana@eu.n.com', 'n.com')).toBe(true);
    expect(addressFits(a, 'dana@other.com', 'n.com')).toBe(false);
    expect(addressFits(a, 'dana@evil-n.com', 'n.com')).toBe(false);
    expect(addressFits(a, 'gone@n.com', 'n.com')).toBe(false);
  });
});

describe('outlevo check -', () => {
  it('reads the email from stdin, as a file is read', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'chk-'));
    const repo = process.cwd();
    const cli = (input: string) => spawnSync(process.execPath, ['--import', join(repo, 'node_modules/tsx/dist/esm/index.mjs'), join(repo, 'src/cli.ts'), 'check', '-'], { cwd, input, encoding: 'utf8' });
    const ok = cli('Subject: Routing for Northwind\n\nHi Dana,\n\nSaw you are hiring two dispatchers. Worth a short call next week?\n\nSam');
    expect(ok.stdout).toContain('No problems found.');
    expect(ok.status).toBe(0);
    const bad = cli('Subject: \n\n');
    expect(bad.status).toBe(1);
    expect(bad.stdout).toMatch(/ERROR/);
  });
});

describe('outlevo --version', () => {
  it('prints the package version without touching .outlevo/', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ver-'));
    const repo = process.cwd();
    const out = execFileSync(process.execPath, ['--import', join(repo, 'node_modules/tsx/dist/esm/index.mjs'), join(repo, 'src/cli.ts'), '--version'], { cwd, encoding: 'utf8' });
    expect(out.trim()).toBe(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version);
    expect(existsSync(join(cwd, '.outlevo'))).toBe(false);
  });
});

describe('CodexCliModel', () => {
  const fakeExec = (seen: { args: string[]; stdin: string; cwd: string }, answer: { file?: string; stdout?: string; err?: any }) => ((_c: string, args: string[], o: any, cb: any) => {
    seen.args = args; seen.cwd = o.cwd;
    setImmediate(() => {
      if (answer.file !== undefined) writeFileSync(args[args.indexOf('--output-last-message') + 1]!, answer.file);
      cb(answer.err ?? null, answer.stdout ?? '');
    });
    return { stdin: { end: (s: string) => { seen.stdin = s; } } };
  }) as any;
  const req = { name: 'x', system: 'be brief', user: 'secret question', schema: { type: 'object' } };
  it('runs codex exec read-only with the prompt on stdin, and parses the last message', async () => {
    const seen = { args: [] as string[], stdin: '', cwd: '' };
    expect(await new CodexCliModel('gpt-x', fakeExec(seen, { file: 'Here: {"ok":true}' })).json(req)).toEqual({ ok: true });
    expect(seen.args.slice(0, 4)).toEqual(['exec', '--skip-git-repo-check', '--sandbox', 'read-only']);
    expect(seen.args[seen.args.indexOf('-m') + 1]).toBe('gpt-x');
    expect(seen.args.at(-1)).toBe('-');
    expect(seen.args.join(' ')).not.toContain('secret question');
    expect(seen.stdin).toContain('secret question');
    expect(seen.stdin).toContain('be brief');
    expect(existsSync(seen.cwd)).toBe(false);
  });
  it('falls back to stdout, and says so plainly when the tool is missing or fails', async () => {
    const seen = { args: [] as string[], stdin: '', cwd: '' };
    expect(await new CodexCliModel('m', fakeExec(seen, { stdout: '{"a":2}' })).json(req)).toEqual({ a: 2 });
    await expect(new CodexCliModel('m', fakeExec(seen, { err: Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }) })).json(req)).rejects.toThrow(/Codex tool was not found.*codex login/);
    await expect(new CodexCliModel('m', fakeExec(seen, { err: new Error('exit 1') })).json(req)).rejects.toThrow(/Codex tool failed/);
    await expect(new CodexCliModel('m', fakeExec(seen, { file: 'no json' })).json(req)).rejects.toThrow(/did not answer in JSON/);
  });
  it('counts against the daily ceiling like every provider', async () => {
    const a = testApp(); const seen = { args: [] as string[], stdin: '', cwd: '' };
    const m = metered(new CodexCliModel('m', fakeExec(seen, { file: '{"ok":true}' })), a.db, 1, a.now);
    await m.json(req);
    expect(usageToday(a.db, 'model_call', a.now())).toBe(1);
    await expect(m.json(req)).rejects.toBeInstanceOf(BudgetExhausted);
  });
});
