import { describe, expect, it } from 'vitest';
import type { ParsedCliEvent } from '@shared/events';
import { ofKind, replay } from '../__fixtures__/replay';
import { createAntigravityParser, mcpName } from './antigravityParser';

const NOW = new Date('2026-12-03T03:00:00.000Z'); // 12:00 KST
const newParser = () => createAntigravityParser({ serverName: 'wook', now: () => NOW, timeZone: 'Asia/Seoul' });
const j = (o: unknown) => JSON.stringify(o);
const upd = (update: Record<string, unknown>) => j({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S-1', update } });
const say = (text: string) => upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const result = (stopReason = 'end_turn') => j({ type: 'bridge.result', stopReason, usage: { inputTokens: 100, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 105 } });

function feed(lines: string[], exitCode: number | null = 0, stderr: string[] = []): ParsedCliEvent[] {
  const p = newParser();
  return [...lines.flatMap((l) => p.pushLine(l)), ...stderr.flatMap((l) => p.pushStderr(l)), ...p.finish(exitCode)];
}

describe('Antigravity CLI 실제 출력 (agy 1.5.23, ACP 다리)', () => {
  it('첫 턴: 세션 ID, 앱 도구 호출·결과, 읽기 도구, 조각을 모은 답, 사용량(입력은 캐시 포함)', () => {
    const ev = replay(newParser(), 'antigravity-first', 0);
    const [session] = ofKind(ev, 'session');
    expect(session!.data).toEqual({ cliSessionId: '1b201db6-0cb0-437d-afad-5ff4eca1fd86' });
    // agy는 바이패스 적용 여부를 알리지 않는다 → permissionMode 없음
    expect(session!.data?.permissionMode).toBeUndefined();
    expect(session!.text).toContain('세션 시작');

    const [mcp] = ofKind(ev, 'mcp_call');
    expect(mcp!.data).toEqual({ tool: 'probe_ping', server: 'wook', callId: 'call_14786912614063136710' });
    const mcpResult = ev.find((e) => e.kind === 'tool_result' && e.data?.callId === 'call_14786912614063136710');
    expect(mcpResult!.text).toBe('앱 도구 probe_ping 결과: pong-123');
    expect(mcpResult!.data?.ok).toBe(true);
    expect(ofKind(ev, 'tool_call').map((e) => e.data?.tool)).toEqual(['read_file']);

    // 메시지 조각 4개는 한 답으로 모인다
    const texts = ofKind(ev, 'text');
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toContain('`pong-123`');
    expect(texts[0]!.text).toContain('첫 줄: 사과 42개');
    expect(ofKind(ev, 'result')[0]).toMatchObject({ text: texts[0]!.text, data: { isError: false, permissionDenials: 0 } });
    // inputTokens 14541은 캐시를 뺀 값 — 앱은 캐시 읽기 10048을 더해 센다
    expect(ofKind(ev, 'usage')[0]!.data).toEqual({ inputTokens: 24589, outputTokens: 341, cachedInputTokens: 10048 });
    expect(ofKind(ev, 'error')).toEqual([]);
    // 문맥 사용량·명령 목록·설정 값·세션 제목 갱신은 버린다
    expect(ofKind(ev, 'system')).toEqual([]);
    expect(ev.every((e) => e.raw !== undefined)).toBe(true);
  });

  it('이어하기: 같은 세션 ID, 이어하기 표시, 앞 턴을 기억한 답', () => {
    const ev = replay(newParser(), 'antigravity-resume', 0);
    const [session] = ofKind(ev, 'session');
    expect(session!.data).toEqual({ cliSessionId: '1b201db6-0cb0-437d-afad-5ff4eca1fd86' });
    expect(session!.text).toContain('세션 이어하기');
    expect(ofKind(ev, 'result')[0]!.text).toContain('MAGPIE-41');
    expect(ofKind(ev, 'usage')[0]!.data).toEqual({ inputTokens: 12856, outputTokens: 183, cachedInputTokens: 10435 });
    expect(ofKind(ev, 'error')).toEqual([]);
  });

  it('도구: 명령 실행(종료 코드·출력), 파일 작성·수정(경로는 이 OS 모양), 읽기, 생각', () => {
    const ev = replay(newParser(), 'antigravity-tools', 0);
    const starts = ofKind(ev, 'command_start');
    const ends = ofKind(ev, 'command_end');
    expect(starts.map((e) => e.text)).toEqual(['$ echo hello-agy']);
    expect(ends[0]!.data).toMatchObject({ tool: 'shell', callId: 'call_13419325788515983929', command: 'echo hello-agy', exitCode: 0, ok: true });
    expect(ends[0]!.text).toBe('명령 완료 (종료 코드 0)');

    const files = ofKind(ev, 'file_change');
    expect(files.map((e) => e.text)).toEqual(['파일 변경: C:\\work\\agy-capture\\out.txt (작성)', '파일 변경: C:\\work\\agy-capture\\note.txt (수정)']);
    expect(files[0]!.data).toEqual({ tool: 'write_file', callId: 'call_13349016654460355619', paths: ['C:\\work\\agy-capture\\out.txt'], ok: true });
    expect(ofKind(ev, 'tool_call').map((e) => e.data?.tool)).toEqual(['read_file']);
    expect(ofKind(ev, 'thinking')).toHaveLength(1);

    expect(ofKind(ev, 'result')[0]).toMatchObject({ data: { isError: false } });
    expect(ofKind(ev, 'result')[0]!.text).toContain('둘째 줄: 귤');
    expect(ofKind(ev, 'usage')[0]!.data).toEqual({ inputTokens: 63563, outputTokens: 786, cachedInputTokens: 42185 });
    expect(ofKind(ev, 'error')).toEqual([]);
  });
});

describe('Antigravity 다리의 줄', () => {
  it('도구 호출을 사이에 둔 말은 따로 낸다 — 결과는 마지막 말', () => {
    const ev = feed([
      j({ type: 'bridge.session', sessionId: 'S-1', resumed: false }),
      say('먼저 확인'),
      say('합니다.'),
      upd({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'mcp_wook_get_work_context', kind: 'other', status: 'in_progress', rawInput: {} }),
      upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'mcp_wook_get_work_context', kind: 'other', status: 'failed', rawOutput: '권한이 없습니다' }),
      say('마쳤습니다.'),
      result(),
    ]);
    expect(ofKind(ev, 'text').map((e) => e.text)).toEqual(['먼저 확인합니다.', '마쳤습니다.']);
    expect(ev.find((e) => e.kind === 'tool_result')!.text).toBe('앱 도구 get_work_context 실패: 권한이 없습니다');
    expect(ofKind(ev, 'result')[0]).toMatchObject({ text: '마쳤습니다.', data: { isError: false } });
  });

  it('실패한 명령: 종료 코드와 출력 첫 줄', () => {
    const ev = feed([
      upd({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'npm test' } }),
      upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', name: 'run_command', kind: 'execute', status: 'completed', rawInput: { CommandLine: 'npm test' }, rawOutput: { output: 'Created At: x\nCommand output:\nFAIL 2 tests\nmore', exit_code: 1 } }),
      result(),
    ]);
    expect(ofKind(ev, 'command_end')[0]).toMatchObject({ text: '명령 실패 (종료 코드 1): FAIL 2 tests', data: { exitCode: 1, ok: false } });
  });

  it('턴을 끝내지 못한 stopReason은 오류, max_tokens는 알림만', () => {
    const cut = feed([say('반쯤'), result('max_turn_requests')]);
    expect(ofKind(cut, 'result')[0]).toMatchObject({ data: { isError: true, errorKind: 'other' } });
    expect(ofKind(cut, 'error')).toHaveLength(1);
    const long = feed([say('긴 답'), result('max_tokens')]);
    expect(ofKind(long, 'result')[0]).toMatchObject({ text: '긴 답', data: { isError: false } });
    expect(ofKind(long, 'system').some((e) => e.text.includes('max_tokens'))).toBe(true);
  });

  it('다리 오류: 이어하기에서 세션을 못 열면 이어하기 실패, 한도·인증은 그 분류', () => {
    const resume = feed([j({ type: 'bridge.error', phase: 'resume', message: 'session/resume 실패: session not found (code -32602)' })], 1);
    expect(ofKind(resume, 'result')[0]).toMatchObject({ data: { isError: true, resumeFailed: true } });

    const limit = feed([j({ type: 'bridge.session', sessionId: 'S-1', resumed: false }), j({ type: 'bridge.error', phase: 'prompt', message: 'RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. (code 429)' })], 1);
    expect(ofKind(limit, 'result')[0]).toMatchObject({ data: { isError: true, errorKind: 'usage_limit' } });

    const auth = feed([j({ type: 'bridge.error', phase: 'new', message: 'login required — run agy --login' })], 1);
    expect(ofKind(auth, 'result')[0]).toMatchObject({ data: { isError: true, errorKind: 'auth' } });
    expect(ofKind(auth, 'error')[0]!.text).toContain('(단계 new)');
  });

  it('결과 없이 끝나면 알리고, agy 로그 줄은 오류로 세지 않는다', () => {
    const ev = feed([say('도중')], 1, ['I1203 19:01:09.123 1234 server.go:42] starting', 'Error: not logged in']);
    expect(ofKind(ev, 'text').map((e) => e.text)).toEqual(['도중']);
    expect(ofKind(ev, 'error').map((e) => e.data?.errorKind)).toEqual(['auth']);
    expect(ofKind(ev, 'system').at(-1)!.text).toBe('결과 이벤트 없이 끝났습니다 (종료 코드 1)');
  });

  it('권한 요청 허용·노력치 조정 알림·할 일 목록', () => {
    const ev = feed([
      j({ type: 'bridge.permission', tool: 'write_file', option: 'allow' }),
      j({ type: 'bridge.notice', message: '이 모델은 노력치 xhigh를 받지 않아 high로 돌립니다' }),
      upd({ sessionUpdate: 'plan', entries: [{ content: '읽기', status: 'completed' }, { content: '고치기', status: 'pending' }] }),
      result(),
    ]);
    const sys = ofKind(ev, 'system').map((e) => e.text);
    expect(sys[0]).toContain('권한 요청이 와서 허용으로 답함: write_file');
    expect(sys[1]).toBe('이 모델은 노력치 xhigh를 받지 않아 high로 돌립니다');
    expect(ofKind(ev, 'tool_call')[0]).toMatchObject({ text: '할 일 목록 1/2 완료: ✓ 읽기 / · 고치기', data: { tool: 'plan' } });
  });

  it('mcp_<서버>_<도구> 이름 풀기 — 도구 이름의 밑줄은 도구 쪽', () => {
    expect(mcpName('mcp_wook_get_work_context', 'wook')).toEqual({ server: 'wook', tool: 'get_work_context' });
    expect(mcpName('mcp_github_search_code', 'wook')).toEqual({ server: 'github', tool: 'search_code' });
    expect(mcpName('read_file', 'wook')).toBeNull();
  });
});
