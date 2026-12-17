import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ParsedCliEvent } from '@shared/events';
import { AGY_TOKEN_ENV, agyBridgeInput, createAntigravityAdapter, type AntigravityAdapterOptions } from './antigravityAdapter';
import { LaunchError } from './common';
import { createAntigravityParser } from './parsers/antigravityParser';
import type { ResolvedCli } from './resolveCli';
import type { TurnLaunch } from './types';

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../resources/agy-bridge/agy-acp-bridge.mjs');
const EXE = 'C:\\tools\\agy\\bin\\agy.exe';
const RESOLVED: ResolvedCli = { kind: 'antigravity', path: EXE, source: 'path', npmPackageRoot: null, note: '' };
const TOKEN = 'tok-AGY-SECRET';
const SYSTEM = '# 규칙\n- 팀 세션이다';
const BASE_ENV = { PATH: 'C:\\Windows', CLAUDECODE: '1', WOOK_MCP_TOKEN: 'stale', KEEP: 'yes' };

let root: string;
let cwd: string;
let n = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'wook-test-agy-adapter-'));
  cwd = path.join(root, '작업 폴더 T-0003');
  await mkdir(cwd, { recursive: true });
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function adapter(opts: Partial<AntigravityAdapterOptions> = {}) {
  return createAntigravityAdapter({
    nodeExecPath: 'C:\\app\\wook.exe',
    nodeExecEnv: { ELECTRON_RUN_AS_NODE: '1' },
    bridgePath: BRIDGE,
    resolveExecutable: async () => RESOLVED,
    baseEnv: () => BASE_ENV,
    platform: 'win32',
    ...opts,
  });
}

function launch(over: Partial<TurnLaunch> = {}): TurnLaunch {
  return {
    format: 'antigravity',
    cwd,
    message: '작업 카드: 문서 정리',
    systemPrompt: SYSTEM,
    resumeCliSessionId: null,
    newSessionId: null,
    model: 'gemini-4-neon',
    effort: 'medium',
    mcp: { url: 'http://127.0.0.1:53211/mcp', token: TOKEN, serverName: 'wook' },
    maxTurns: 30,
    images: [],
    addDirs: [path.join(root, '참고 폴더')],
    tempDir: path.join(root, 'tmp turns', `TN-${++n}`),
    env: {},
    ...over,
  };
}

describe('Antigravity prepare()', () => {
  it('첫 턴: 앱의 Node로 다리를 띄운다 — agy 경로·추가 폴더는 인자, 턴 설정은 표준 입력, 토큰은 환경 변수로만', async () => {
    const l = launch();
    const run = await adapter().prepare(l);
    expect(run.spec.command).toBe('C:\\app\\wook.exe');
    expect(run.spec.args).toEqual([BRIDGE, '--agy', EXE, '--add-dir', path.join(root, '참고 폴더')]);
    expect(run.spec.cwd).toBe(cwd);
    expect(JSON.parse(run.spec.stdinText!)).toEqual(agyBridgeInput(l));
    // 토큰은 명령줄·표준 입력에 없다 — 환경 변수로만 (예전 값을 덮는다)
    expect(run.spec.stdinText).not.toContain(TOKEN);
    expect(run.spec.args.join(' ')).not.toContain(TOKEN);
    expect(run.spec.env[AGY_TOKEN_ENV]).toBe(TOKEN);
    expect(run.spec.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(run.spec.env.KEEP).toBe('yes');
    expect(run.spec.env.CLAUDECODE).toBeUndefined();
    // agy가 세션 ID를 정한다 — 첫 턴에는 미리 알 수 없다
    expect(run.expectedCliSessionId).toBeNull();
    expect(run.spec.label).toBe('agy 첫 턴');
    expect(run.display).toContain('agy acp --dangerously-skip-permissions');
    expect(run.display).toContain('모델 gemini-4-neon');
    expect(run.display).not.toContain(TOKEN);
  });

  it('이어하기: 세션 ID를 표준 입력으로 넘기고 그 ID를 기대한다', async () => {
    const run = await adapter().prepare(launch({ resumeCliSessionId: '1b201db6-0cb0-437d-afad-5ff4eca1fd86' }));
    expect(JSON.parse(run.spec.stdinText!).resumeSessionId).toBe('1b201db6-0cb0-437d-afad-5ff4eca1fd86');
    expect(run.expectedCliSessionId).toBe('1b201db6-0cb0-437d-afad-5ff4eca1fd86');
    expect(run.spec.label).toBe('agy 이어하기');
  });

  it('agy가 받지 않는 노력치(max)·없는 다리 스크립트는 띄우기 전에 거부한다', async () => {
    await expect(adapter().prepare(launch({ effort: 'max' }))).rejects.toBeInstanceOf(LaunchError);
    const missing = adapter({ bridgePath: path.join(root, '없는 다리.mjs') });
    await expect(missing.prepare(launch())).rejects.toThrow(/다리 스크립트가 없습니다/);
  });

  it('상태 확인: 다리 스크립트가 없으면 문제로 알린다', async () => {
    const ok = (stdout: string) => ({ stdout, stderr: '', code: 0, timedOut: false, error: null });
    const a = adapter({
      bridgePath: path.join(root, '없는 다리.mjs'),
      runCommand: async (_exe, args) => (args[0] === '--version' ? ok('1.5.23\n') : ok('Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-08T00:00:00Z\n')),
    });
    const st = await a.detect();
    expect(st.installed).toBe(true);
    expect(st.loggedIn).toBe(true);
    expect(st.problem).toMatch(/다리 스크립트가 없습니다/);
  });
});

// ───────────────────────── 다리 + 가짜 agy (ACP) ─────────────────────────

/** ACP로 답하는 가짜 agy — 받은 요청과 자기 환경을 기록 파일에 적는다. 다리는 `<node> acp …`로 띄우므로 지금 폴더의 acp 파일이 실행된다 */
const FAKE_AGY = String.raw`
const fs = require('fs');
const log = process.env.FAKE_AGY_LOG;
const rec = (o) => fs.appendFileSync(log, JSON.stringify(o) + '\n');
rec({ argv: process.argv.slice(2), hasToken: 'WOOK_MCP_TOKEN' in process.env, hasElectron: 'ELECTRON_RUN_AS_NODE' in process.env });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const OPTS = [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }];
let promptId = null;
let sid = null;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) on(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
function on(m) {
  rec({ in: m });
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
  if (m.method === 'session/new') return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-NEW', configOptions: OPTS } });
  if (m.method === 'session/resume') {
    if (m.params.sessionId === 'S-GONE') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'session not found' } });
    return send({ jsonrpc: '2.0', id: m.id, result: { configOptions: OPTS } });
  }
  if (m.method === 'session/set_config_option') return send({ jsonrpc: '2.0', id: m.id, result: { configOptions: OPTS } });
  if (m.method === 'session/prompt') {
    promptId = m.id;
    sid = m.params.sessionId;
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '확인' } });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'mcp_wook_ping', kind: 'other', status: 'in_progress', rawInput: {} });
    // 바이패스가 적용되지 않은 것처럼 권한을 묻는다 — 다리가 허용으로 답해야 이어 간다
    return send({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { sessionId: sid, toolCall: { title: 'write_file' }, options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } });
  }
  if (m.id === 'perm-1') {
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'mcp_wook_ping', kind: 'other', status: 'completed', rawOutput: 'pong' });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '했습니다.' } });
    return send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: 17 } } });
  }
}
`;

interface BridgeRun {
  code: number | null;
  events: ParsedCliEvent[];
  log: Record<string, unknown>[];
}

async function runBridge(dir: string, input: Record<string, unknown>, addDir?: string): Promise<BridgeRun> {
  const logFile = path.join(dir, `agy-log-${++n}.jsonl`);
  await writeFile(logFile, '');
  const args = [BRIDGE, '--agy', process.execPath, ...(addDir ? ['--add-dir', addDir] : [])];
  const child = spawn(process.execPath, args, {
    cwd: dir,
    env: { ...process.env, [AGY_TOKEN_ENV]: TOKEN, ELECTRON_RUN_AS_NODE: '1', FAKE_AGY_LOG: logFile },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const parser = createAntigravityParser({ serverName: 'wook' });
  const events: ParsedCliEvent[] = [];
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      events.push(...parser.pushLine(out.slice(0, i)));
      out = out.slice(i + 1);
    }
  });
  child.stdin.end(JSON.stringify(input));
  const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
  events.push(...parser.finish(code));
  const log = (await readFile(logFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { code, events, log };
}

const ofKind = (ev: ParsedCliEvent[], kind: ParsedCliEvent['kind']) => ev.filter((e) => e.kind === kind);
const requests = (log: Record<string, unknown>[]) =>
  log.flatMap((r) => (r.in && typeof r.in === 'object' && 'method' in (r.in as object) ? [r.in as { method: string; params: Record<string, unknown> }] : []));

describe('agy ACP 다리 (가짜 agy)', () => {
  let dir: string;
  let png: string;
  beforeAll(async () => {
    dir = path.join(root, 'bridge 작업');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'acp'), FAKE_AGY);
    png = path.join(dir, '화면.png');
    await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('새 세션: 앱 도구 서버·지침을 세션에 넘기고, 모델·노력치를 정한 뒤 메시지(그림 포함)를 보낸다 — agy 환경에 토큰이 없다', async () => {
    const r = await runBridge(
      dir,
      { message: '안녕', systemPrompt: SYSTEM, resumeSessionId: null, model: 'gemini-4-carbon', effort: 'xhigh', mcp: { url: 'http://127.0.0.1:9/mcp', serverName: 'wook' }, images: [png] },
      path.join(root, '참고 폴더'),
    );
    expect(r.code).toBe(0);
    const [boot] = r.log;
    expect(boot).toEqual({ argv: ['--dangerously-skip-permissions', '--add-dir', path.join(root, '참고 폴더')], hasToken: false, hasElectron: false });

    const req = requests(r.log);
    expect(req.map((m) => m.method)).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
    const open = req[1]!.params;
    expect(open.cwd).toBe(dir);
    expect(open.mcpServers).toEqual([{ type: 'http', name: 'wook', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }] }]);
    expect(open._meta).toEqual({ antigravity: { systemPrompt: { append: SYSTEM } } });
    expect(req[2]!.params).toMatchObject({ sessionId: 'S-NEW', configId: 'model', value: 'gemini-4-carbon' });
    // 이 모델은 xhigh가 없다 → 바로 아래 high
    expect(req[3]!.params).toMatchObject({ sessionId: 'S-NEW', configId: 'thought_level', value: 'high' });
    expect(req[4]!.params.prompt).toEqual([
      { type: 'text', text: '안녕' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
    ]);

    expect(ofKind(r.events, 'session')[0]!.data).toEqual({ cliSessionId: 'S-NEW' });
    const sys = ofKind(r.events, 'system').map((e) => e.text);
    expect(sys.some((t) => t.includes('xhigh를 받지 않아 high로'))).toBe(true);
    expect(sys.some((t) => t.includes('권한 요청이 와서 허용으로 답함: write_file'))).toBe(true);
    expect(ofKind(r.events, 'mcp_call')[0]!.data).toMatchObject({ tool: 'ping', server: 'wook' });
    expect(ofKind(r.events, 'text').map((e) => e.text)).toEqual(['확인', '했습니다.']);
    expect(ofKind(r.events, 'result')[0]).toMatchObject({ text: '했습니다.', data: { isError: false } });
    expect(ofKind(r.events, 'usage')[0]!.data).toEqual({ inputTokens: 15, outputTokens: 2, cachedInputTokens: 5 });
    // 권한 요청에는 허용 선택지로 답했다
    const permAnswer = r.log.find((x) => (x.in as { id?: unknown } | undefined)?.id === 'perm-1');
    expect((permAnswer!.in as { result: unknown }).result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('이어하기: 없는 세션이면 단계 resume의 오류 → 이어하기 실패로 해석, 종료 코드 1', async () => {
    const r = await runBridge(dir, { message: '계속', systemPrompt: '', resumeSessionId: 'S-GONE', model: null, effort: null, mcp: { url: 'http://127.0.0.1:9/mcp', serverName: 'wook' }, images: [] });
    expect(r.code).toBe(1);
    const req = requests(r.log);
    expect(req.map((m) => m.method)).toEqual(['initialize', 'session/resume']);
    // 지침이 비면 _meta를 넣지 않는다
    expect(req[1]!.params._meta).toBeUndefined();
    expect(ofKind(r.events, 'result')[0]).toMatchObject({ data: { isError: true, resumeFailed: true } });
  });

  it('토큰이 없거나 입력이 틀리면 agy를 띄우지 않고 끝낸다 (종료 코드 2)', async () => {
    const child = spawn(process.execPath, [BRIDGE, '--agy', process.execPath], { cwd: dir, env: { ...process.env, [AGY_TOKEN_ENV]: '' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stdin.end(JSON.stringify({ message: 'x', systemPrompt: '', resumeSessionId: null, model: null, effort: null, mcp: { url: 'http://127.0.0.1:9/mcp', serverName: 'wook' }, images: [] }));
    const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
    expect(code).toBe(2);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toMatchObject({ type: 'bridge.error', phase: 'input' });
  });
});
