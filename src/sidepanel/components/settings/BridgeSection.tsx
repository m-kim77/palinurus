import { useState } from 'react';
import { t } from '../../../lib/i18n';
import { bridgePort, newBridgeToken, type BridgeSettings, type Settings } from '../../../lib/settings';
import type { BridgeState } from '../../bridge';
import { BridgeView, claudeAddCommand, codexToml, CopyBlock, hideToken, mcpJson, statusText } from '../Bridge';
import { DelegateRuns } from '../DelegateRuns';
import { DelegateModelsField } from './DelegateModelsField';
import { Check, NumberField } from './fields';
import { Info } from './Info';

export function BridgeSection({ settings, save, bridge }: { settings: Settings; save: (s: Settings) => void; bridge?: BridgeState }) {
  const b = settings.bridge ?? {};
  const set = (patch: Partial<BridgeSettings>) => save({ ...settings, bridge: { ...b, ...patch } });
  const [confirmToken, setConfirmToken] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const port = bridgePort(settings);
  const token = b.token ?? '';
  /** Snippets follow the token field: hidden until Show, while Copy always takes the real token. */
  const display = (snippet: string) => (showToken ? snippet : hideToken(snippet, token));
  const st = statusText(bridge?.status ?? { state: 'off' }, port);
  return (
    <section id="set-mcp" data-testid="bridge-settings">
      <h3>
        {t('MCP 연결 (Claude Code · Codex)', 'MCP connection (Claude Code · Codex)')}
        <Info>
          {t(
            '브릿지는 127.0.0.1에서만 열리고, 패널과 브릿지는 토큰을 직접 보내지 않고 서로 토큰을 아는지 확인한 뒤에만 연결됩니다. 여러 클라이언트를 동시에 켜도 먼저 켠 쪽이 포트를 열고 나머지는 그쪽을 거쳐 같은 패널을 씁니다. AI 탭, 사이트 제한, 결제·삭제·전송 전 확인이 채팅과 똑같이 적용되며, 사이드 패널이 열려 있는 동안만 동작합니다. 웹 검색과 표 도구는 넘기지 않습니다(클라이언트가 직접 합니다).',
            'The bridge listens on 127.0.0.1 only, and the panel and the bridge connect only after each proves it knows the token (the token itself is never sent). Several clients can run at once: the first one opens the port and the others go through it to the same panel. The AI tabs, the site limit and the question before pay / delete / send apply exactly as in the chat, and it works only while the side panel is open. Web search and the table tool are not offered (the clients do those themselves).',
          )}
        </Info>
      </h3>
      <Check
        testId="bridge-enabled"
        checked={!!b.enabled}
        // The token is made the first time the connection is turned on.
        onChange={(on) => set({ enabled: on, token: b.token ?? newBridgeToken() })}
        label={t('MCP 클라이언트가 이 확장의 브라우저 도구를 쓰게 하기', "Let MCP clients use this extension's browser tools")}
        desc={t('Claude Code, Codex 등. 사이드 패널이 열려 있는 동안만 동작합니다.', 'Claude Code, Codex and others. Works only while the side panel is open.')}
      />
      {b.enabled && (
        <>
          <div className={st.ok ? 'status ok' : 'status'} data-testid="bridge-status">
            {st.text}
          </div>
          {st.notice && (
            <p className="warn-box" role="alert" data-testid="bridge-stale-hub">
              {st.notice}
            </p>
          )}
          {bridge && <DelegateRuns delegates={bridge.delegates} />}
          <DelegateModelsField settings={settings} save={save} />
          <Check
            testId="delegate-diagnose"
            checked={settings.diagnoseStuck !== false}
            onChange={(on) => save({ ...settings, diagnoseStuck: on })}
            label={t('막힌 실행의 이유를 모델에게 한 번 묻기', 'Ask the model once why a run got stuck')}
            desc={t('작업이 끝나지 않은 채 멈추면 같은 모델에게 도구 없이 질문 하나를 합니다(토큰이 조금 듭니다). 답은 이 컴퓨터에서 오류 보고를 만들 때만 쓰이고, 아무것도 자동으로 보내지 않습니다.', 'When a run stops unfinished, the same model gets one question with no tools (it costs a few tokens). The answer is used only to prepare a problem report on this computer; nothing is sent automatically.')}
          />
          <label className="field">
            <span>{t('포트 (PALINURUS_PORT)', 'Port (PALINURUS_PORT)')}</span>
            <NumberField min={1024} max={65535} value={port} onCommit={(n) => set({ port: n })} data-testid="bridge-port" />
          </label>
          <label className="field">
            <span>{t('페어링 토큰 (PALINURUS_TOKEN)', 'Pairing token (PALINURUS_TOKEN)')}</span>
            <div className="row tight">
              <input data-testid="bridge-token" readOnly type={showToken ? 'text' : 'password'} value={token} autoComplete="off" />
              <button className="ghost" data-testid="bridge-token-show" onClick={() => setShowToken(!showToken)}>
                {showToken ? t('숨김', 'Hide') : t('보기', 'Show')}
              </button>
              <button className="ghost" data-testid="bridge-token-copy" onClick={() => navigator.clipboard.writeText(token)}>
                {t('복사', 'Copy')}
              </button>
              <button className="ghost" data-testid="bridge-token-new" title={t('지금 토큰을 쓰는 MCP 설정은 다시 넣어야 합니다', 'MCP configs that use the current token must be updated')} onBlur={() => setConfirmToken(false)}
                onClick={() => {
                  if (confirmToken) set({ token: newBridgeToken() });
                  setConfirmToken(!confirmToken);
                }}
              >
                {confirmToken ? t('기존 연결이 끊깁니다. 한 번 더 눌러 교체', 'Existing clients will disconnect. Press again to replace') : t('새 토큰', 'New token')}
              </button>
            </div>
          </label>
          <p className="hint small">
            {t(
              'Claude Code: 터미널에서 아래 한 줄을 실행하고 Claude Code를 다시 시작하세요(복사하면 토큰이 들어갑니다). 경로는 이 저장소의 실제 위치로 바꾸세요. Claude 앱 안의 터미널에서 안 되면 운영체제의 터미널에서 실행하세요.',
              "Claude Code: run this one line in a terminal and restart Claude Code (Copy includes the token). Replace the path with where this repository is. If it does not work from the terminal inside the Claude app, run it in the operating system's own terminal.",
            )}
          </p>
          <CopyBlock wrap testId="bridge-claude-add" text={claudeAddCommand(port, token)} shown={display(claudeAddCommand(port, token))} />
          <details className="more" data-testid="bridge-mcp-json-fold">
            <summary>{t('프로젝트의 .mcp.json에 두기', "Keep it in the project's .mcp.json")}</summary>
            <p className="hint small">
              {t(
                '아래를 .mcp.json에 넣고 PALINURUS_TOKEN 환경 변수에 토큰을 지정하세요(.mcp.json에 토큰을 직접 적었다면 저장소에 올리지 마세요). 환경 변수는 그 뒤에 새로 연 터미널과 앱만 봅니다.',
                'Put this in .mcp.json and set the PALINURUS_TOKEN environment variable to the token (if you write the token into .mcp.json itself, do not commit it). Only terminals and apps started afterwards see the variable.',
              )}
            </p>
            <CopyBlock testId="bridge-mcp-json" text={mcpJson(port)} />
          </details>
          <p className="hint small">{t('Codex: ~/.codex/config.toml에 추가하세요 (복사하면 토큰이 들어갑니다).', 'Codex: add this to ~/.codex/config.toml (Copy includes the token).')}</p>
          <CopyBlock testId="bridge-codex-toml" text={codexToml(port, token)} shown={display(codexToml(port, token))} />
          {bridge && <BridgeView bridge={bridge} embedded />}
        </>
      )}
    </section>
  );
}
