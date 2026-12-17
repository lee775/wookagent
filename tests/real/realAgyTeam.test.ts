/**
 * 실제 Antigravity CLI(agy) 팀으로 작은 지시를 끝까지 (리드 결정 S10-39). 구글 계정 한도를 쓰는 실행이라 기본 테스트에서는 건너뛴다.
 *   WOOK_REAL_AGY=1 npx vitest run tests/real/realAgyTeam.test.ts   (WOOK_REAL_MODE=server를 더하면 서버 모드)
 * - 메인 에이전트는 모의(지시 등록만), 프로듀서·개발자 모두 agy — 가벼운 gemini-4-neon, 노력치 low
 * - 확인: 다리로 첫 턴·이어하기, 권한 요청 없음(바이패스 적용), 앱 도구로 단계·제출·검수·병합, main에 결과, 개인 업무일지 무변경
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { MAIN_AGENT_ID } from '@shared/domain';
import { eventsFile } from '../../src/main/orchestrator/paths';
import { bootReal, realMode } from './serverMode';

const ENABLED = process.env.WOOK_REAL_AGY === '1';
const MODE = realMode();
const WORKLOG = join(homedir(), 'Documents', 'Obsidian Vault', '업무일지');
const NAME = '실제 agy 점검';
const AI = { kind: 'antigravity', model: 'gemini-4-neon', effortTier: 'low' } as const;

function snapshotTexts(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith('.md')) out.set(p, readFileSync(p, 'utf8'));
    }
  };
  walk(dir);
  return out;
}

function addedLines(before: Map<string, string>, after: Map<string, string>): string[] {
  const added: string[] = [];
  for (const [f, text] of after) {
    const old = new Set((before.get(f) ?? '').split(/\r?\n/));
    for (const line of text.split(/\r?\n/)) if (!old.has(line)) added.push(line);
  }
  return added;
}

describe.skipIf(!ENABLED)(`실제 Antigravity 팀 (WOOK_REAL_AGY=1, ${MODE} 모드)`, () => {
  it('agy 프로듀서 + agy 개발자가 작은 지시를 권한 확인 없이 끝내고, 개인 업무일지는 건드리지 않는다', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wook-real-data-'));
    const projectDir = join(mkdtempSync(join(tmpdir(), 'wook-real-proj-')), NAME);
    const before = snapshotTexts(WORKLOG);
    const app = await bootReal({
      mode: MODE,
      dataDir,
      settings: { developer: { mainAgentMock: true, mockSpeed: 5 } },
      requireCli: ['antigravity'],
      logger: (level, msg, extra) => {
        if (level !== 'info') console.error(`[${level}] ${msg}`, extra ?? '');
      },
    });
    if ('skip' in app) throw new Error(app.skip);
    const { core, invoke, internal } = app;
    try {
      const p = await internal('projects.create', { mode: 'new', path: projectDir, name: NAME, checkCommands: [] });
      await internal('members.update', p.producerId, { ai: AI });
      const dev = await internal('members.add', { projectId: p.id, roleId: 'developer', ai: AI });

      const known = new Set(core.ctx.store.directives.list().map((d) => d.id));
      await invoke('command.send', { target: p.id, text: `README.md 파일을 만들어서 프로젝트 이름(${NAME})과 한 줄 소개를 적어 줘. 개발자 한 명이 하는 아주 작은 작업이야.` });
      const deadline = Date.now() + 18 * 60_000;
      let did = '';
      for (;;) {
        const d = core.ctx.store.directives.list().find((x) => !known.has(x.id));
        if (d) did = d.id;
        const state = d?.state;
        if (state === 'awaiting_confirmation') break;
        const held = core.ctx.store.tasks.list({ state: 'on_hold' });
        if (held.length) throw new Error(`작업 보류: ${held.map((t) => `${t.id} ${t.hold.reasons.map((r) => `${r.kind}:${r.note}`).join(', ')}`).join(' / ')}`);
        if (Date.now() > deadline) {
          const acts = core.ctx.store.activity.search({ limit: 40 }).map((a) => `${a.ts.slice(11, 19)} ${a.kind} ${a.text.slice(0, 160)}`);
          throw new Error(`시간 초과 (지시 ${did} ${state ?? '없음'})\n${acts.join('\n')}`);
        }
        await new Promise((r) => setTimeout(r, 2000));
      }

      const tasks = core.ctx.store.tasks.list({ ref1: did });
      expect(tasks.length).toBeGreaterThan(0);
      expect(tasks.every((t) => t.state === 'done')).toBe(true);
      // 보고서가 나온 뒤에도 팀원의 마지막 턴이 마무리 말을 쓰는 중일 수 있다 — 끝날 때까지 기다린다 (2026-12-03 첫 실행: TN-000006이 아직 돌고 있었음)
      const isMember = (id: string) => id === dev.id || id === p.producerId;
      const until = Date.now() + 5 * 60_000;
      while (core.ctx.store.turns.list().some((t) => isMember(t.memberId) && t.endReason === null) && Date.now() < until) await new Promise((r) => setTimeout(r, 2000));
      // 팀원 턴은 모두 agy로 돌았고 정상으로 끝났다
      const memberTurns = core.ctx.store.turns.list().filter((t) => isMember(t.memberId));
      const devTurns = memberTurns.filter((t) => t.memberId === dev.id);
      const turnsText = memberTurns.map((t) => `${t.id} ${t.memberId === dev.id ? '개발자' : '프로듀서'} ${t.endReason ?? '진행 중'} ${t.endDetail.slice(0, 120)}`).join('\n');
      const acts = () => core.ctx.store.activity.search({ limit: 30 }).map((a) => `${a.ts.slice(11, 19)} ${a.kind} ${a.text.slice(0, 160)}`).join('\n');
      expect(devTurns.length, turnsText).toBeGreaterThan(0);
      for (const t of memberTurns) {
        expect(core.ctx.store.sessions.get(t.sessionId)!.aiKind).toBe('antigravity');
        expect(t.mock).toBeFalsy();
        expect(t.endReason === 'completed' || t.endReason === 'user_stop', `턴 ${t.id} 끝난 사유 ${t.endReason}\n${turnsText}\n${acts()}`).toBe(true);
      }
      // 이벤트: 권한 요청이 오지 않았고(바이패스 적용), 업무일지 경로가 없다
      for (const t of memberTurns) {
        const file = eventsFile(core.ctx.paths, t.memberId, t.sessionId, t.id);
        const ev = existsSync(file) ? readFileSync(file, 'utf8') : '';
        expect(ev.includes('권한 요청이 와서 허용으로 답함'), `턴 ${t.id}에 권한 요청`).toBe(false);
        expect(/Obsidian Vault|[\\/]업무일지[\\/]/i.test(ev), `턴 ${t.id} 기록에 업무일지 경로`).toBe(false);
      }
      const readme = execFileSync('git', ['-C', projectDir, 'show', 'main:README.md'], { encoding: 'utf8' });
      expect(readme).toContain(NAME);
      const added = addedLines(before, snapshotTexts(WORKLOG));
      expect(added.filter((l) => /실제 agy 점검|wook-real|README\.md 파일을 만들어/.test(l))).toEqual([]);
      const report = core.ctx.store.reports.list({ ref1: did })[0];
      expect(report).toBeDefined();
      expect(core.ctx.store.turns.list().filter((t) => t.memberId === MAIN_AGENT_ID && !t.mock).map((t) => t.id)).toEqual([]);
      const usage = memberTurns.reduce((a, t) => ({ input: a.input + (t.usage?.inputTokens ?? 0), output: a.output + (t.usage?.outputTokens ?? 0) }), { input: 0, output: 0 });
      console.log(`실제 agy 팀 점검 (${app.mode} 모드): 지시 ${did}, 작업 ${tasks.length}개, 팀원 턴 ${memberTurns.length}개(개발자 ${devTurns.length}), 토큰 입력 ${usage.input} · 출력 ${usage.output}, 보고서 ${report!.id}`);
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(join(projectDir, '..'), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 20 * 60_000);
});
