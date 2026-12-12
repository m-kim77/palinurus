# MCP 연결 (Claude Code · Codex)

[← README](../README.ko.md)

`mcp-bridge/`는 Claude Code, Codex 같은 MCP 클라이언트가 이 확장의 브라우저 도구(`get_page`, `click`, `type`, `navigate`, `screenshot`, `get_html`, `load_all`, `search_text`, `run_steps`, `fill_form`, `ask_page`, `list_images`, `view_images`, `list_tabs`, `check_links`, `inspect_request`, `list_requests`, `get_request`, 켜 두면 Recon 도구 `resend_request`·`endpoint_map`·`check_security_headers`·`get_storage`·`search_sources`·`get_source`·`list_sockets`·`get_frames`·`compare_access` …)를 내 Chrome에서 쓰게 하는 MCP 서버입니다.

```
Claude Code / Codex ─(MCP stdio)─> mcp-bridge ─(127.0.0.1 WebSocket + 토큰)─> 사이드 패널 ─> 채팅과 같은 도구
```

1. 저장소 최상위에서 `npm install`을 실행하면 브릿지 의존성도 함께 설치됩니다. Node 22.18 이상은 브릿지의 TypeScript를 바로 실행하므로 빌드 단계가 없습니다.
2. 사이드 패널 → **설정 → MCP 연결 (Claude Code · Codex)** 을 켭니다(기본은 꺼짐). 페어링 토큰이 만들어지고, 포트는 바꾸지 않으면 18741입니다. 두 클라이언트용 설정이 복사할 수 있게 표시됩니다.
3. 아래처럼 클라이언트에 등록하고 클라이언트를 실행합니다. 연결되면 사이드 패널의 **MCP** 탭에 초록 점이 켜지고, 어느 클라이언트가 어느 탭에서 무엇을 했는지와 걸린 시간·결과가 기록됩니다.

**Claude Code**: 프로젝트의 `.mcp.json`

```json
{
  "mcpServers": {
    "palinurus": {
      "command": "node",
      "args": ["/path/to/palinurus/mcp-bridge/src/index.ts"],
      "env": { "PALINURUS_TOKEN": "${PALINURUS_TOKEN}", "PALINURUS_PORT": "18741" }
    }
  }
}
```

`${PALINURUS_TOKEN}`은 Claude Code가 환경 변수에서 채웁니다(`~/.zshrc`에 `export PALINURUS_TOKEN=…`). 그래서 토큰 없이 파일을 저장소에 올릴 수 있습니다. 프로젝트에 아예 남기지 않으려면 사용자 범위로 등록하세요.

```bash
claude mcp add palinurus --scope user -e PALINURUS_TOKEN=<토큰> -e PALINURUS_PORT=18741 -- node /path/to/palinurus/mcp-bridge/src/index.ts
```

**Codex**: `~/.codex/config.toml`

```toml
[mcp_servers.palinurus]
command = "node"
args = ["/path/to/palinurus/mcp-bridge/src/index.ts"]
# 결제·삭제·전송 클릭은 사이드 패널에서 답할 때까지 기다립니다. Codex 기본값은 60초입니다.
tool_timeout_sec = 600

[mcp_servers.palinurus.env]
PALINURUS_TOKEN = "<설정 → MCP 연결의 토큰>"
PALINURUS_PORT = "18741"
```

토큰을 파일 대신 셸 환경 변수로 두려면 `env` 표에서 빼고 `[mcp_servers.palinurus]` 아래에 `env_vars = ["PALINURUS_TOKEN"]`을 넣으세요. `codex mcp add palinurus --env PALINURUS_TOKEN=<토큰> -- node /path/to/palinurus/mcp-bridge/src/index.ts`로도 같은 항목이 만들어집니다(`tool_timeout_sec`는 직접 추가).

**동시에 켜기**: 클라이언트마다 자기 브릿지 프로세스를 띄웁니다. 먼저 뜬 브릿지가 포트를 열어 허브가 되고, 나중에 뜬 브릿지는 포트가 쓰이는 것을 보고 같은 토큰으로 허브에 붙어 중계합니다. 그래서 Claude Code와 Codex(또는 각각 여러 세션)를 한 포트, 한 사이드 패널로 동시에 쓸 수 있습니다. 포트를 가진 클라이언트가 끝나면 다른 브릿지가 1초 안에 넘겨받고 패널이 다시 연결됩니다. 모든 클라이언트에 같은 토큰과 포트를 주세요.

**적용되는 규칙** (채팅과 같음)
- 탭: 채팅 위의 AI 탭(직접 고른 탭, 없으면 첫 호출 때 보고 있던 탭)만 씁니다. `list_tabs`·`switch_tab`·`open_tab`도 그 안에서만 동작합니다. 클라이언트마다 현재 탭과 마지막 스냅샷을 따로 가지므로, `<page_changes>`는 그 클라이언트가 본 페이지 기준입니다.
- 사이트 제한과 링크 점검 스위치(설정 → 사이트 제한).
- 결제·구매·삭제·전송 버튼 클릭(그런 폼에서 Enter 포함)은 **허용 / 거부**를 기다립니다. 막대는 패널의 모든 탭 위에 뜨고 시스템 알림도 옵니다. 거부하면 다시 시도하지 말라는 오류가 클라이언트에 돌아갑니다. 설정 → 에이전트의 "누르기 전에 물어보기"가 채팅과 클라이언트에 함께 적용됩니다.
- `run_steps`와 `fill_form`은 위험한 단계마다 한 번 부를 때처럼 묻고(막대에 단계가 나옵니다), 거부된 단계가 있으면 실행 전체가 거부로 끝납니다. `ask_page`는 모델 연결이 있을 때만 넘기며, 설정 → 모델에서 고른 읽기 모델로 읽습니다.
- 동작 뒤에 CAPTCHA나 봇 확인이 뜨면 패널에 **탭으로 가기** 버튼이 있는 알림과 시스템 알림이 뜨고, 호출은 직접 풀 때까지 최대 90초 기다린 뒤 새 페이지를 돌려주거나 아직 떠 있다고 알립니다. 클라이언트에게는 절대 풀려고 하지 말라고 알립니다.
- 호출은 한 번에 하나씩 실행됩니다. 채팅이나 자동화 실행이 브라우저를 쓰는 동안에는 "busy"로 거절됩니다.
- `web_search`와 `present_table`은 넘기지 않습니다. 웹 검색과 표는 클라이언트가 직접 합니다. `load_all`이 모은 글과 `list_images`의 번호는 클라이언트마다 따로 둡니다. 한 탭의 두 클라이언트는 서로의 것을 보지 못하고, 연결이 끊긴 클라이언트의 것은 지웁니다. 결과는 텍스트이며, `screenshot`(긴 페이지 전체 한 장은 `overview: true`, 긴 페이지는 여러 열로, 다음 장은 `overview_page`, 화면 높이 조각은 `part`/`parts`), `view_images`(고른 이미지를 모은 한 장), `read_file`로 읽은 이미지 파일만 이미지로 돌아갑니다.

**보안**: 브릿지는 127.0.0.1에서만 열리고, 웹페이지 Origin의 WebSocket 연결은 거절합니다. 패널과 각 브릿지는 다른 메시지를 주고받기 전에 양쪽 nonce에 대한 HMAC-SHA256으로 서로 토큰을 아는지 증명합니다. 토큰 자체는 전송되지 않습니다. 따라서 포트를 가로챈 프로그램이 패널을 움직일 수 없고, 웹페이지가 패널인 척할 수도 없습니다. Chrome이 쉬는 서비스 워커를 멈추기 때문에 사이드 패널이 열려 있는 동안만 동작합니다. 설정에서 **새 토큰**을 누르면 모든 클라이언트 설정의 토큰을 바꿔야 합니다.
