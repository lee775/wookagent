#!/usr/bin/env node
/**
 * 욱채 → Antigravity CLI(agy) 다리 — 팀원 턴 하나를 ACP(Agent Client Protocol, JSON-RPC 한 줄씩)로 돌린다 (리드 결정 S10-39).
 *
 *   node agy-acp-bridge.mjs --agy <agy 실행 파일> [--add-dir <폴더>]...  < 턴 설정 JSON(표준 입력)
 *
 * 왜 다리가 있나: agy는 `-p`(한 번 실행) 모드에서 앱 도구 서버(MCP)를 사용자 전역 설정으로만 받는다. ACP는 세션마다 서버 주소·토큰 머리글·지침
 * 덧붙임을 받으므로 대표 전역 설정을 건드리지 않고 팀원마다 다른 토큰을 줄 수 있다. 앱의 프로세스 실행기는 표준 입력을 한 번 쓰고 닫으므로, 주고받기는
 * 이 다리가 맡는다. 정지는 실행기가 다리와 agy를 프로세스 트리째 끝낸다.
 *
 * 턴 설정 JSON: { message, systemPrompt, resumeSessionId|null, model|null, effort|null, mcp: { url, serverName }, images: [절대 경로] }
 * 앱 도구 토큰은 환경 변수 WOOK_MCP_TOKEN으로 받는다 — agy에는 ACP 머리글로만 넘기고 agy의 환경에서는 지운다 (agy가 띄우는 명령이 읽지 못하게).
 *
 * 순서: agy acp --dangerously-skip-permissions → initialize → session/new 또는 session/resume(앱 도구 서버 + 지침 덧붙임)
 *      → session/set_config_option(model, thought_level) → session/prompt → 결과 → agy 종료를 기다린다.
 * 출력(표준 출력, JSON 한 줄씩): agy의 session/update 알림 원문 + 다리의 줄
 *   {"type":"bridge.session","sessionId":"…","resumed":true|false}
 *   {"type":"bridge.permission","tool":"…","option":"…"}   바이패스인데 권한 요청이 왔을 때 — 허용으로 답하고 알린다
 *   {"type":"bridge.notice","message":"…"}                 알림 (모델이 받지 않는 노력치를 바로 아래 값으로 돌림 등)
 *   {"type":"bridge.result","stopReason":"…","usage":{…}}
 *   {"type":"bridge.error","phase":"…","message":"…","code":…}
 * 종료 코드: 0 결과를 받음 · 1 실패 · 2 입력 오류. 외부 의존성 없음.
 */
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const TOKEN_ENV = 'WOOK_MCP_TOKEN';
/** agy가 시작해 initialize에 답하기까지 (첫 실행은 로그인 확인 등으로 느리다) */
const INIT_TIMEOUT_MS = 90_000;
/** 세션 열기 — 앱 도구 서버 연결이 이 안에서 일어난다 */
const OPEN_TIMEOUT_MS = 180_000;
const CONFIG_TIMEOUT_MS = 60_000;
/** 결과 뒤 agy가 스스로 끝나기를 기다리는 시간 — 대화 기록을 마저 쓰게 */
const EXIT_WAIT_MS = 5_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const STDERR_TAIL = 20;

let lastOut = Promise.resolve();
let lastErr = Promise.resolve();
function emit(obj) {
  const line = `${JSON.stringify(obj)}\n`;
  lastOut = new Promise((resolve) => process.stdout.write(line, () => resolve()));
}
function warn(text) {
  const line = `${text}\n`;
  lastErr = new Promise((resolve) => process.stderr.write(line, () => resolve()));
}
/** 종료 코드만 정하고 쓰기가 끝나면 끝난다 (모의 에이전트와 같은 방식 — Windows에서 process.exit()을 바로 부르지 않는다) */
async function exitWith(code) {
  process.exitCode = code;
  await Promise.all([lastOut, lastErr]);
  setTimeout(() => process.exit(code), 3000).unref();
}

class BridgeError extends Error {
  constructor(phase, message, code = null) {
    super(message);
    this.phase = phase;
    this.code = code;
  }
}

function parseArgs(argv) {
  const o = { agy: null, addDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a !== '--agy' && a !== '--add-dir') return { error: `알 수 없는 인자입니다: ${a}` };
    if (v === undefined || v === '') return { error: `${a} 값이 없습니다` };
    i++;
    if (a === '--agy') o.agy = v;
    else o.addDirs.push(v);
  }
  if (!o.agy) return { error: '--agy <실행 파일>이 필요합니다' };
  return o;
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s.replace(/^﻿/, '');
}

function parseLaunch(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    return { error: `턴 설정 JSON을 읽지 못했습니다: ${e.message}` };
  }
  const s = (v) => (typeof v === 'string' ? v : null);
  if (!j || typeof j !== 'object') return { error: '턴 설정이 객체가 아닙니다' };
  const mcp = j.mcp && typeof j.mcp === 'object' ? j.mcp : null;
  if (!s(j.message)) return { error: '턴 설정에 message가 없습니다' };
  if (!mcp || !s(mcp.url) || !s(mcp.serverName)) return { error: '턴 설정에 mcp.url·mcp.serverName이 없습니다' };
  return {
    message: j.message,
    systemPrompt: s(j.systemPrompt) ?? '',
    resumeSessionId: s(j.resumeSessionId),
    model: s(j.model),
    effort: s(j.effort),
    mcp: { url: mcp.url, serverName: mcp.serverName },
    images: Array.isArray(j.images) ? j.images.filter((p) => typeof p === 'string') : [],
  };
}

/** 첨부 이미지 → ACP 그림 블록. 너무 크거나 읽지 못하면 경로만 글로 알린다 */
function promptBlocks(launch, imageOk) {
  const blocks = [{ type: 'text', text: launch.message }];
  const skipped = [];
  for (const file of launch.images) {
    const mimeType = IMAGE_MIME[path.extname(file).toLowerCase()];
    try {
      if (!imageOk || !mimeType) throw new Error(imageOk ? '형식' : '그림 입력 미지원');
      if (statSync(file).size > MAX_IMAGE_BYTES) throw new Error('크기');
      blocks.push({ type: 'image', mimeType, data: readFileSync(file).toString('base64') });
    } catch {
      skipped.push(file);
    }
  }
  if (skipped.length) blocks.push({ type: 'text', text: `첨부 이미지(직접 열어 보세요):\n${skipped.join('\n')}` });
  return blocks;
}

/** agy의 환경: 앱 도구 토큰과 이 다리를 Node로 돌리려고 넣은 ELECTRON_RUN_AS_NODE는 뺀다 (agy가 띄우는 명령·Electron 앱에 새지 않게) */
const DROP_ENV = new Set([TOKEN_ENV, 'ELECTRON_RUN_AS_NODE']);
function childEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (DROP_ENV.has(k.toUpperCase())) delete env[k];
  return env;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    emit({ type: 'bridge.error', phase: 'input', message: args.error, code: null });
    return exitWith(2);
  }
  const launch = parseLaunch(await readStdin());
  if (launch.error) {
    emit({ type: 'bridge.error', phase: 'input', message: launch.error, code: null });
    return exitWith(2);
  }
  const token = (process.env[TOKEN_ENV] ?? '').trim();
  if (!token) {
    emit({ type: 'bridge.error', phase: 'input', message: `앱 도구 토큰(${TOKEN_ENV})이 없습니다`, code: null });
    return exitWith(2);
  }

  const agyArgs = ['acp', '--dangerously-skip-permissions'];
  for (const d of args.addDirs) agyArgs.push('--add-dir', d);
  const child = spawn(args.agy, agyArgs, { cwd: process.cwd(), env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  const stderrTail = [];
  let exited = null;
  const exitP = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      resolve(exited);
    });
  });
  const pending = new Map();
  let nextId = 1;
  let sessionId = null;

  const failAll = (err) => {
    for (const { reject, timer } of pending.values()) {
      if (timer) clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };
  child.on('error', (e) => {
    // 띄우지 못하면 exit 이벤트가 오지 않는다 — 끝난 것으로 적어 아래에서 기다리지 않게 한다
    failAll(new BridgeError('spawn', `agy를 실행하지 못했습니다: ${e.message}`));
    if (!exited) exited = { code: null, signal: null };
  });
  void exitP.then(({ code, signal }) => {
    const tail = stderrTail.slice(-5).join(' / ');
    failAll(new BridgeError('agent_exit', `agy가 응답 전에 끝났습니다 (종료 코드 ${code ?? '없음'}${signal ? `, ${signal}` : ''})${tail ? `: ${tail}` : ''}`, code));
  });
  child.stdin.on('error', () => {
    // agy가 먼저 끝나 입력 관이 닫힘 — 끝난 사실은 exit 이벤트가 알린다
  });

  const write = (msg) => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const request = (method, params, timeoutMs, phase) =>
    new Promise((resolve, reject) => {
      if (exited) return reject(new BridgeError(phase, `agy가 이미 끝났습니다 (종료 코드 ${exited.code ?? '없음'})`, exited.code));
      const id = nextId++;
      const timer = timeoutMs
        ? setTimeout(() => {
            pending.delete(id);
            reject(new BridgeError(phase, `${method} 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다`));
          }, timeoutMs)
        : null;
      pending.set(id, {
        timer,
        resolve: (m) => (m.error ? reject(new BridgeError(phase, rpcErrorText(m.error), m.error.code ?? null)) : resolve(m.result ?? {})),
        reject,
      });
      write({ jsonrpc: '2.0', id, method, params });
    });

  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderrBuf += d;
    let nl;
    while ((nl = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, nl).replace(/\r$/, '');
      stderrBuf = stderrBuf.slice(nl + 1);
      if (!line.trim()) continue;
      stderrTail.push(line.slice(0, 300));
      if (stderrTail.length > STDERR_TAIL) stderrTail.shift();
      warn(line);
    }
  });

  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
  });

  function onLine(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      warn(`agy: ${line.slice(0, 500)}`);
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (p.timer) clearTimeout(p.timer);
      p.resolve(m);
      return;
    }
    if (m.method === 'session/update') {
      emit(m);
      return;
    }
    if (m.method === 'session/request_permission' && m.id !== undefined) {
      // 바이패스(--dangerously-skip-permissions)면 오지 않는다. 오면 허용으로 답해 턴을 이어 가고 알린다
      const options = Array.isArray(m.params?.options) ? m.params.options : [];
      const opt = options.find((o) => o?.kind === 'allow_always') ?? options.find((o) => /allow/.test(String(o?.kind ?? ''))) ?? null;
      write({ jsonrpc: '2.0', id: m.id, result: { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } } });
      emit({ type: 'bridge.permission', tool: String(m.params?.toolCall?.title ?? m.params?.toolCall?.name ?? ''), option: opt ? String(opt.optionId) : null });
      return;
    }
    if (m.id !== undefined && m.method !== undefined) {
      // 파일·터미널을 클라이언트에 맡기는 요청 — initialize에서 쓰지 않는다고 알렸다
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `욱채 다리는 ${m.method}를 처리하지 않습니다` } });
    }
  }

  let code = 0;
  try {
    const init = await request(
      'initialize',
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wookagent', version: '1' } },
      INIT_TIMEOUT_MS,
      'initialize',
    );
    const caps = init.agentCapabilities ?? {};
    const mcpServers = [{ type: 'http', name: launch.mcp.serverName, url: launch.mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }];
    // 지침은 매 턴 넣는다 — 이어하기에서 새 덧붙임이 예전 것을 바꾼다 (S10-39 확인)
    const meta = launch.systemPrompt.trim() ? { _meta: { antigravity: { systemPrompt: { append: launch.systemPrompt } } } } : {};
    const cwd = process.cwd();
    let opened;
    if (launch.resumeSessionId) {
      opened = await request('session/resume', { sessionId: launch.resumeSessionId, cwd, mcpServers, ...meta }, OPEN_TIMEOUT_MS, 'resume');
      sessionId = launch.resumeSessionId;
    } else {
      opened = await request('session/new', { cwd, mcpServers, ...meta }, OPEN_TIMEOUT_MS, 'new');
      sessionId = typeof opened.sessionId === 'string' ? opened.sessionId : null;
      if (!sessionId) throw new BridgeError('new', 'session/new 결과에 sessionId가 없습니다');
    }
    emit({ type: 'bridge.session', sessionId, resumed: !!launch.resumeSessionId });
    let configOptions = Array.isArray(opened?.configOptions) ? opened.configOptions : null;
    if (launch.model) {
      const r = await request('session/set_config_option', { sessionId, configId: 'model', value: launch.model }, CONFIG_TIMEOUT_MS, 'model');
      if (Array.isArray(r.configOptions)) configOptions = r.configOptions;
    }
    if (launch.effort) {
      const value = effortFor(launch.effort, configOptions);
      if (value !== launch.effort) emit({ type: 'bridge.notice', message: `이 모델은 노력치 ${launch.effort}를 받지 않아 ${value}로 돌립니다` });
      await request('session/set_config_option', { sessionId, configId: 'thought_level', value }, CONFIG_TIMEOUT_MS, 'effort');
    }
    const result = await request('session/prompt', { sessionId, prompt: promptBlocks(launch, caps.promptCapabilities?.image === true) }, 0, 'prompt');
    emit({ type: 'bridge.result', stopReason: typeof result.stopReason === 'string' ? result.stopReason : null, usage: result.usage ?? null });
  } catch (e) {
    const err = e instanceof BridgeError ? e : new BridgeError('bridge', e instanceof Error ? e.message : String(e));
    emit({ type: 'bridge.error', phase: err.phase, message: err.message, code: err.code ?? null, ...(sessionId ? { sessionId } : {}) });
    code = 1;
  }

  // agy를 끝낸다: 입력을 닫고 잠시 기다린 뒤에도 돌면 끝낸다
  if (!exited) {
    child.stdin.end();
    const timer = setTimeout(() => {
      if (!exited) child.kill();
    }, EXIT_WAIT_MS);
    await exitP;
    clearTimeout(timer);
  }
  return exitWith(code);
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
/**
 * 정한 노력치를 그 모델이 받는 값으로 — 모델마다 thought_level 값이 다르다 (Gemini 4 Carbon·agy의 Claude는 xhigh가 없다). 받지 않으면 바로 아래 값,
 * 없으면 받는 값 가운데 가장 높은 것. 값 목록을 모르면 그대로 넘긴다
 */
function effortFor(effort, configOptions) {
  const opt = Array.isArray(configOptions) ? configOptions.find((o) => o?.id === 'thought_level') : null;
  const values = Array.isArray(opt?.options) ? opt.options.map((o) => o?.value).filter((v) => typeof v === 'string') : [];
  if (!values.length || values.includes(effort)) return effort;
  const at = EFFORT_ORDER.indexOf(effort);
  const lower = at > 0 ? EFFORT_ORDER.slice(0, at).reverse().find((v) => values.includes(v)) : undefined;
  return lower ?? values[values.length - 1];
}

function rpcErrorText(err) {
  if (!err || typeof err !== 'object') return String(err);
  const msg = typeof err.message === 'string' ? err.message : JSON.stringify(err);
  const data = err.data === undefined ? '' : typeof err.data === 'string' ? err.data : JSON.stringify(err.data);
  return data && !msg.includes(data) ? `${msg}: ${data.slice(0, 1000)}` : msg;
}

main().catch(async (e) => {
  emit({ type: 'bridge.error', phase: 'bridge', message: `다리 내부 오류: ${e?.stack ?? e}`, code: null });
  await exitWith(1);
});
