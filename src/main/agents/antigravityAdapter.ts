/**
 * Antigravity CLI(agy) 어댑터 (리드 결정 S10-39). agy 1.5.23의 ACP(`agy acp`)로 확인했다.
 *
 * <node> resources/agy-bridge/agy-acp-bridge.mjs --agy <agy 실행 파일> [--add-dir <폴더>]...  < 턴 설정 JSON(표준 입력)
 *
 * - 다리가 `agy acp --dangerously-skip-permissions`를 띄우고 ACP로 세션을 연다: 앱 도구 서버(주소 + Authorization 머리글)와 지침
 *   (_meta.antigravity.systemPrompt.append)을 세션마다 넘기고, 모델·노력치(thought_level)를 정한 뒤 메시지를 보낸다. 이어하기는 session/resume <세션 ID>.
 *   `-p` 모드는 앱 도구 서버를 대표 전역 설정(mcp_config.json)으로만 받아 팀원마다 토큰을 줄 수 없어 쓰지 않는다.
 * - 다리는 앱의 Node로 돈다 (Electron은 ELECTRON_RUN_AS_NODE=1) — 모의 어댑터와 같은 실행 파일(nodeExecPath·nodeExecEnv).
 * - 토큰은 환경 변수 WOOK_MCP_TOKEN으로만 다리에 준다 (표준 입력 JSON·명령줄에는 넣지 않는다). 다리는 agy의 환경에서 그것을 지운다.
 * - 대표 개인 설정과 떼어 놓지 못하는 것: ~/.gemini/GEMINI.md(개인 전역 지침)는 ACP에서 끌 방법을 찾지 못했다 — 앱 작업 규칙(prompts.ts)에서
 *   개인 작업 규칙을 따르지 않게 한다 (Codex의 ~/.codex/AGENTS.md와 같다). 개인 MCP 설정(~/.gemini/antigravity/mcp_config.json)이 ACP 세션에도
 *   실리는지는 확인하지 못했다
 * - 메인 에이전트 자리에는 앉히지 않는다 (MAIN_AI_KINDS) — ACP로 앱 도구 대기 시간을 정할 수 없어 host_exec(최대 30분)를 기다리지 못할 수 있다
 * - 사용 조건: Antigravity FAQ는 고치지 않은 agy를 headless·ACP·다른 하네스의 도구로 부르는 것을 허용한다 (agy의 로그인 토큰을 직접 쓰지 않는다)
 */
import { existsSync } from 'node:fs';
import type { AgentAdapter, CliStatus, EventParser, PreparedRun, TurnLaunch } from './types';
import { ANTIGRAVITY_EFFORTS, LaunchError, buildChildEnv, displayCommand, validateLaunch } from './common';
import { detectCli, resolveCli, type ResolvedCli } from './resolveCli';
import { createAntigravityParser } from './parsers/antigravityParser';
import type { AdapterBaseOptions } from './claudeAdapter';

export interface AntigravityAdapterOptions extends AdapterBaseOptions {
  /** 다리를 실행할 Node 실행 파일 (앱에서는 Electron 실행 파일) */
  nodeExecPath: string;
  /** 그 실행 파일을 Node로 쓰기 위한 환경 변수 (예: ELECTRON_RUN_AS_NODE=1) */
  nodeExecEnv: Record<string, string>;
  /** resources/agy-bridge/agy-acp-bridge.mjs 절대 경로 */
  bridgePath: string;
}

/** 다리가 앱 도구 토큰을 읽는 환경 변수 */
export const AGY_TOKEN_ENV = 'WOOK_MCP_TOKEN';

/** 다리가 표준 입력으로 받는 턴 설정 (resources/agy-bridge/agy-acp-bridge.mjs parseLaunch와 같아야 한다) */
export interface AgyBridgeInput {
  message: string;
  systemPrompt: string;
  resumeSessionId: string | null;
  model: string | null;
  effort: string | null;
  mcp: { url: string; serverName: string };
  images: string[];
}

export function agyBridgeInput(launch: TurnLaunch): AgyBridgeInput {
  return {
    message: launch.message,
    systemPrompt: launch.systemPrompt,
    resumeSessionId: launch.resumeCliSessionId,
    model: launch.model,
    effort: launch.effort,
    mcp: { url: launch.mcp.url, serverName: launch.mcp.serverName },
    images: launch.images,
  };
}

export function createAntigravityAdapter(opts: AntigravityAdapterOptions): AgentAdapter {
  const platform = opts.platform ?? process.platform;
  const resolveExe = async (): Promise<ResolvedCli> => {
    if (opts.resolveExecutable) return opts.resolveExecutable();
    const r = await resolveCli('antigravity', { override: opts.pathOverride?.() ?? null, platform, env: opts.baseEnv?.() ?? process.env });
    if (!r.ok) throw new LaunchError(r.reason, true); // 실행 파일 문제 → AI 종류 단위로 막는다 (CLI-15)
    return r.cli;
  };
  const bridgeProblem = (): string | null => (existsSync(opts.bridgePath) ? null : `agy 다리 스크립트가 없습니다: ${opts.bridgePath}`);

  return {
    kind: 'antigravity',
    async detect(): Promise<CliStatus> {
      let st: CliStatus;
      if (opts.resolveExecutable) {
        let resolved: ResolvedCli;
        try {
          resolved = await opts.resolveExecutable();
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          return { installed: false, path: null, version: null, loggedIn: null, problem: reason, detail: reason };
        }
        st = await detectCli('antigravity', { platform, env: opts.baseEnv?.(), statusEnv: opts.statusEnv?.(), run: opts.runCommand, resolved: { ok: true, cli: resolved } });
      } else {
        st = await detectCli('antigravity', { override: opts.pathOverride?.() ?? null, platform, env: opts.baseEnv?.(), statusEnv: opts.statusEnv?.(), run: opts.runCommand });
      }
      const bridge = bridgeProblem();
      if (!bridge || !st.installed) return st;
      return { ...st, problem: st.problem ?? bridge, detail: `${st.detail} · ${bridge}` };
    },
    async prepare(launch: TurnLaunch): Promise<PreparedRun> {
      const { resume } = await validateLaunch('Antigravity CLI', launch, ANTIGRAVITY_EFFORTS);
      const cli = await resolveExe();
      const bridge = bridgeProblem();
      if (bridge) throw new LaunchError(bridge, true);
      const args = [opts.bridgePath, '--agy', cli.path];
      for (const d of launch.addDirs) args.push('--add-dir', d);
      const stdinText = JSON.stringify(agyBridgeInput(launch));
      const env = buildChildEnv(opts.baseEnv?.() ?? process.env, { ...opts.nodeExecEnv, ...launch.env, [AGY_TOKEN_ENV]: launch.mcp.token }, platform);
      const shown = [
        launch.model ? `모델 ${launch.model}` : '모델 agy 기본',
        launch.effort ? `노력치 ${launch.effort}` : null,
        resume ? `이어하기 ${launch.resumeCliSessionId}` : '새 세션',
      ].filter(Boolean);
      return {
        spec: { command: opts.nodeExecPath, args, cwd: launch.cwd, env, stdinText, label: resume ? 'agy 이어하기' : 'agy 첫 턴' },
        expectedCliSessionId: resume ? launch.resumeCliSessionId : null,
        cleanup: [],
        display: `${displayCommand(opts.nodeExecPath, args, stdinText.length)} → agy acp --dangerously-skip-permissions (${shown.join(' · ')})`,
      };
    },
    createParser(launch: TurnLaunch): EventParser {
      return createAntigravityParser({ serverName: launch.mcp.serverName, now: opts.now, timeZone: opts.timeZone });
    },
  };
}
