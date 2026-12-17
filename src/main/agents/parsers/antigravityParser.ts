/**
 * Antigravity CLI(agy) ACP 다리 출력 해석 (resources/agy-bridge/agy-acp-bridge.mjs — agy 1.5.23 실제 출력 기준, __fixtures__/antigravity-*.jsonl, 리드 결정 S10-39).
 * 줄 형식:
 *  - agy의 session/update 알림 원문 {"jsonrpc":"2.0","method":"session/update","params":{"sessionId","update":{"sessionUpdate":…}}}
 *    agent_message_chunk · agent_thought_chunk(글 조각 — 모아서 하나로 낸다) · tool_call · tool_call_update · plan ·
 *    usage_update · session_info_update · available_commands_update · config_option_update (마지막 넷은 버린다)
 *  - 다리의 줄 {"type":"bridge.session"|"bridge.permission"|"bridge.result"|"bridge.error", …}
 * agy는 바이패스 적용 여부를 알리지 않는다 → session 이벤트에 permissionMode를 넣지 않는다 (Codex와 같다).
 * 앱 도구 이름은 mcp_<서버>_<도구> (예: mcp_wook_get_work_context).
 */
import type { ParsedCliEvent } from '@shared/events';
import type { EventParser } from '../types';
import { ErrorTracker, arr, firstLine, fmtTokens, isRecord, num, oneLine, parseJsonLine, str, stripAnsi, type ParserOptions } from './util';

/** 로그 줄 (Go glog "I1203 19:01:09.123 …", 시각으로 시작하는 줄) — 분류하지 않는다 */
const LOG_LINE = /^\s*(?:[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}|\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2})/;
/** 턴을 끝내지 못한 stopReason (ACP) */
const ERROR_STOP = new Set(['max_turn_requests', 'refusal', 'cancelled']);
/** 버리는 갱신 — 화면에 쓸 내용이 없다 (문맥 사용량·세션 제목·명령 목록·설정 값) */
const IGNORED_UPDATES = new Set(['usage_update', 'session_info_update', 'available_commands_update', 'config_option_update', 'current_mode_update', 'user_message_chunk']);

export function createAntigravityParser(opts: ParserOptions): EventParser {
  const errors = new ErrorTracker(opts);
  const started = new Set<string>();
  let message = '';
  let thought = '';
  let lastAgentText: string | null = null;
  let planText: string | null = null;
  let resultSeen = false;
  let finished = false;

  return {
    pushLine(line: string): ParsedCliEvent[] {
      if (line.trim() === '') return [];
      const parsed = parseJsonLine(line);
      if (!parsed.ok) return [...flush(), ...unparsed(line)];
      const obj = parsed.value;
      try {
        return handle(obj);
      } catch (e) {
        return [{ kind: 'system', text: `이벤트 해석 실패 (${str(obj.type) ?? str(obj.method) ?? ''}): ${e instanceof Error ? e.message : String(e)}`, raw: obj }];
      }
    },
    pushStderr(line: string): ParsedCliEvent[] {
      const t = stripAnsi(line).replace(/\r$/, '');
      if (t.trim() === '') return [];
      const ev: ParsedCliEvent = { kind: 'stderr', text: t, raw: line };
      // agy 내부 로그는 분류하지 않는다 — 판정은 다리의 bridge.error·bridge.result로 한다
      if (LOG_LINE.test(t) || /^\s*warning:/i.test(t)) return [ev];
      return [ev, ...errors.ifClassified(t, line, { dropRepeat: true })];
    },
    finish(exitCode: number | null): ParsedCliEvent[] {
      if (finished) return [];
      finished = true;
      const out = flush();
      if (resultSeen) return out;
      out.push({ kind: 'system', text: `결과 이벤트 없이 끝났습니다 (종료 코드 ${exitCode ?? '없음'})`, data: { exitCode, isError: true }, raw: { type: 'finish', exitCode } });
      return out;
    },
  };

  function flushThought(): ParsedCliEvent[] {
    const t = thought.trim();
    thought = '';
    return t ? [{ kind: 'thinking', text: t, raw: { sessionUpdate: 'agent_thought', text: t } }] : [];
  }

  function flushMessage(): ParsedCliEvent[] {
    const t = message.trim();
    message = '';
    if (!t) return [];
    lastAgentText = t;
    return [{ kind: 'text', text: t, raw: { sessionUpdate: 'agent_message', text: t } }];
  }

  /** 모아 둔 글 조각을 이벤트로 — 도구 호출 앞, 결과 앞, 끝에서 */
  function flush(): ParsedCliEvent[] {
    return [...flushThought(), ...flushMessage()];
  }

  function unparsed(line: string): ParsedCliEvent[] {
    const t = stripAnsi(line).trim();
    const classified = errors.ifClassified(t, line);
    if (classified.length > 0) return classified;
    return [{ kind: 'system', text: `해석하지 못한 출력: ${oneLine(t, 500)}`, raw: line }];
  }

  function handle(o: Record<string, unknown>): ParsedCliEvent[] {
    if (str(o.method) === 'session/update') {
      const params = isRecord(o.params) ? o.params : {};
      const u = isRecord(params.update) ? params.update : null;
      if (!u) return [{ kind: 'system', text: '내용 없는 session/update', raw: o }];
      return onUpdate(u, o);
    }
    switch (str(o.type)) {
      case 'bridge.session': {
        const id = str(o.sessionId);
        const how = o.resumed === true ? '세션 이어하기' : '세션 시작';
        return [{ kind: 'session', text: `${how}${id ? ` · ${id}` : ''} · 바이패스 옵션 전달 (CLI 확인 없음)`, data: id ? { cliSessionId: id } : {}, raw: o }];
      }
      case 'bridge.notice':
        return [{ kind: 'system', text: oneLine(str(o.message) ?? '', 500), raw: o }];
      case 'bridge.permission':
        return [{ kind: 'system', text: `바이패스인데 권한 요청이 와서 허용으로 답함${str(o.tool) ? `: ${oneLine(str(o.tool)!, 200)}` : ''}`, raw: o }];
      case 'bridge.result':
        return [...flush(), ...onResult(o)];
      case 'bridge.error':
        return [...flush(), ...onBridgeError(o)];
      default:
        return [{ kind: 'system', text: `알 수 없는 이벤트: ${str(o.type) ?? str(o.method) ?? '(type 없음)'}`, raw: o }];
    }
  }

  function onUpdate(u: Record<string, unknown>, raw: Record<string, unknown>): ParsedCliEvent[] {
    const kind = str(u.sessionUpdate) ?? '';
    if (IGNORED_UPDATES.has(kind)) return [];
    switch (kind) {
      case 'agent_message_chunk': {
        const out = flushThought();
        message += chunkText(u);
        return out;
      }
      case 'agent_thought_chunk': {
        const out = flushMessage();
        thought += chunkText(u);
        return out;
      }
      case 'tool_call':
      case 'tool_call_update':
        return [...flush(), ...onToolCall(u, raw, kind === 'tool_call')];
      case 'plan': {
        const entries = arr(u.entries).filter(isRecord);
        const done = entries.filter((e) => str(e.status) === 'completed').length;
        const list = entries.map((e) => `${str(e.status) === 'completed' ? '✓' : '·'} ${oneLine(str(e.content) ?? '', 60)}`).join(' / ');
        const text = oneLine(`할 일 목록 ${done}/${entries.length} 완료${list ? `: ${list}` : ''}`, 500);
        if (text === planText) return [];
        planText = text;
        return [...flush(), { kind: 'tool_call', text, data: { tool: 'plan' }, raw }];
      }
      default:
        return [{ kind: 'system', text: `알 수 없는 갱신: ${kind || '(sessionUpdate 없음)'}`, raw }];
    }
  }

  function onToolCall(u: Record<string, unknown>, raw: Record<string, unknown>, isStart: boolean): ParsedCliEvent[] {
    const id = str(u.toolCallId) ?? '';
    const name = str(u.name) ?? '';
    const toolKind = str(u.kind) ?? '';
    const status = str(u.status) ?? '';
    const title = str(u.title) ?? name;
    const input = isRecord(u.rawInput) ? u.rawInput : isRecord(u.args) ? u.args : {};
    const done = status === 'completed' || status === 'failed';
    const ok = status === 'completed';
    const out: ParsedCliEvent[] = [];
    /** 시작 이벤트를 한 번만 — 시작 없이 끝난 갱신이 와도 시작부터 낸다 */
    const startOnce = (ev: ParsedCliEvent) => {
      if (started.has(id) || !(isStart || done)) return;
      started.add(id);
      out.push(ev);
    };
    const mcp = mcpName(name, opts.serverName);

    if (mcp) {
      const own = mcp.server === opts.serverName;
      const data = { tool: mcp.tool, server: mcp.server, callId: id };
      startOnce({ kind: 'mcp_call', text: own ? `앱 도구 호출: ${mcp.tool}` : `MCP 도구 호출: ${mcp.server}/${mcp.tool}`, data, raw });
      if (!done) return out;
      started.delete(id);
      const detail = outputText(u);
      out.push({ kind: 'tool_result', text: `${own ? `앱 도구 ${mcp.tool}` : `MCP ${mcp.server}/${mcp.tool}`} ${ok ? '결과' : '실패'}${detail ? `: ${oneLine(detail, 300)}` : ''}`, data: { ...data, ok }, raw });
      return out;
    }

    if (toolKind === 'execute') {
      const command = str(input.CommandLine) ?? str(input.command) ?? title;
      const data = { tool: 'shell', callId: id, command };
      startOnce({ kind: 'command_start', text: `$ ${oneLine(command, 300)}`, data, raw });
      if (!done) return out;
      started.delete(id);
      const rawOut = isRecord(u.rawOutput) ? u.rawOutput : null;
      const exitCode = num(rawOut?.exit_code) ?? null;
      const output = commandOutput(str(rawOut?.output) ?? outputText(u));
      const success = ok && (exitCode === null || exitCode === 0);
      const label = success
        ? `명령 완료 (종료 코드 ${exitCode ?? 0})`
        : `명령 실패${exitCode !== null ? ` (종료 코드 ${exitCode})` : status ? ` (${status})` : ''}${output ? `: ${firstLine(output, 200)}` : ''}`;
      out.push({ kind: 'command_end', text: label, data: { ...data, exitCode, ok: success }, raw });
      return out;
    }

    if (toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move') {
      // 파일 변경은 끝났을 때만 낸다 (Codex file_change와 같다)
      if (!done) return out;
      started.delete(id);
      const paths = changedPaths(u, input);
      const verb = name === 'write_file' ? '작성' : toolKind === 'delete' ? '삭제' : toolKind === 'move' ? '이동' : '수정';
      const list = paths.map((p) => `${p} (${verb})`).join(', ');
      out.push({ kind: 'file_change', text: `파일 변경: ${list || '(경로 없음)'}${ok ? '' : ' — 실패'}`, data: { tool: name || toolKind, callId: id, paths, ok }, raw });
      return out;
    }

    // 그 밖의 도구 (읽기·찾기·웹·생각 등)
    const tool = name || toolKind || '도구';
    startOnce({ kind: 'tool_call', text: `도구 ${tool}${title && title !== tool ? `: ${oneLine(title, 200)}` : ''}`, data: { tool, callId: id }, raw });
    if (!done) return out;
    started.delete(id);
    const detail = ok ? '' : outputText(u);
    out.push({ kind: 'tool_result', text: `도구 ${tool} ${ok ? '완료' : '실패'}${detail ? `: ${oneLine(detail, 300)}` : ''}`, data: { tool, callId: id, ok }, raw });
    return out;
  }

  function onResult(o: Record<string, unknown>): ParsedCliEvent[] {
    resultSeen = true;
    const out: ParsedCliEvent[] = [];
    const u = isRecord(o.usage) ? o.usage : null;
    if (u) {
      // agy의 inputTokens는 캐시를 뺀 값이다 (total = input + output + cachedRead) — 앱은 캐시를 포함한 입력으로 센다 (Claude 결과와 같다)
      const fresh = num(u.inputTokens);
      const cachedRead = num(u.cachedReadTokens);
      const cachedWrite = num(u.cachedWriteTokens);
      const output = num(u.outputTokens);
      const thoughtTokens = num(u.thoughtTokens);
      const input = fresh === undefined ? undefined : fresh + (cachedRead ?? 0) + (cachedWrite ?? 0);
      const data: NonNullable<ParsedCliEvent['data']> = {};
      if (input !== undefined) data.inputTokens = input;
      if (output !== undefined) data.outputTokens = output;
      if (cachedRead !== undefined) data.cachedInputTokens = cachedRead;
      out.push({
        kind: 'usage',
        text: `사용량 · 입력 ${fmtTokens(input)}${cachedRead !== undefined ? ` (캐시 ${fmtTokens(cachedRead)})` : ''} · 출력 ${fmtTokens(output)}${thoughtTokens ? ` (추론 ${fmtTokens(thoughtTokens)})` : ''}`,
        data,
        raw: o,
      });
    }
    const stop = str(o.stopReason) ?? '';
    if (ERROR_STOP.has(stop)) {
      const msg = `턴이 끝까지 가지 못했습니다 (stopReason ${stop})`;
      out.push(...errors.forced(msg, o, { kind: 'other' }));
      out.push({ kind: 'result', text: lastAgentText ?? msg, data: { isError: true, errorKind: 'other', permissionDenials: 0 }, raw: o });
      return out;
    }
    if (stop === 'max_tokens') out.push({ kind: 'system', text: '답이 출력 토큰 상한에서 잘렸습니다 (stopReason max_tokens)', raw: o });
    out.push({ kind: 'result', text: lastAgentText ?? '', data: { isError: false, permissionDenials: 0 }, raw: o });
    return out;
  }

  function onBridgeError(o: Record<string, unknown>): ParsedCliEvent[] {
    resultSeen = true;
    const phase = str(o.phase) ?? '';
    const msg = str(o.message) ?? 'agy 실행 실패';
    const cls = errors.classify(msg);
    // 이어하기에서 세션을 열지 못한 것은 (한도·인증·앱 도구 문제가 아니면) 이어하기 실패로 본다 — 오케스트레이터가 새 세션으로 넘긴다
    if (phase === 'resume' && cls.kind === 'other') cls.resumeFailed = true;
    const out = errors.forced(phase ? `${msg} (단계 ${phase})` : msg, o, cls);
    const data: NonNullable<ParsedCliEvent['data']> = { isError: true, errorKind: cls.kind, permissionDenials: 0 };
    if (cls.resetAt) data.resetAt = cls.resetAt;
    if (cls.resumeFailed) data.resumeFailed = true;
    out.push({ kind: 'result', text: msg, data, raw: o });
    return out;
  }
}

function chunkText(u: Record<string, unknown>): string {
  const c = isRecord(u.content) ? u.content : null;
  return c && str(c.type) === 'text' ? (str(c.text) ?? '') : '';
}

/** mcp_<서버>_<도구> → 서버·도구. 앱 도구 서버 이름을 먼저 본다 (도구 이름에는 밑줄이 든다) */
export function mcpName(name: string, serverName: string): { server: string; tool: string } | null {
  const own = `mcp_${serverName}_`;
  if (name.startsWith(own) && name.length > own.length) return { server: serverName, tool: name.slice(own.length) };
  const m = /^mcp_([A-Za-z0-9-]+)_(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : null;
}

/** 도구 결과 글: rawOutput(글 또는 {output}) → content[].content.text */
function outputText(u: Record<string, unknown>): string {
  if (typeof u.rawOutput === 'string') return u.rawOutput;
  if (isRecord(u.rawOutput) && typeof u.rawOutput.output === 'string') return u.rawOutput.output;
  return arr(u.content)
    .map((b) => (isRecord(b) && isRecord(b.content) ? (str(b.content.text) ?? '') : ''))
    .filter((s) => s !== '')
    .join('\n');
}

/** run_command 결과 글의 머리("Created At … Command output:")를 떼고 명령 출력만 */
function commandOutput(text: string): string {
  const i = text.indexOf('Command output:');
  return (i >= 0 ? text.slice(i + 'Command output:'.length) : text).trim();
}

/** 바뀐 파일 경로: 도구 인자의 Path(이 OS 모양) → diff 경로 → locations. ACP의 "/C:/…"는 "C:\…"로 */
function changedPaths(u: Record<string, unknown>, input: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (p: string | undefined) => {
    if (!p) return;
    const n = nativePath(p);
    if (!out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
  };
  add(str(input.Path) ?? str(input.path) ?? str(input.TargetFile));
  if (!out.length) for (const c of arr(u.content)) if (isRecord(c) && str(c.type) === 'diff') add(str(c.path));
  if (!out.length) for (const l of arr(u.locations)) if (isRecord(l)) add(str(l.path));
  return out;
}

function nativePath(p: string): string {
  return /^\/[A-Za-z]:\//.test(p) ? p.slice(1).replace(/\//g, '\\') : p;
}
