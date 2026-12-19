# MCP 연결 (Claude Code · Codex)

[← README](../README.ko.md)

`mcp-bridge/`는 Claude Code, Codex 같은 MCP 클라이언트가 이 확장의 브라우저 도구(`get_page`, `click`, `type`, `navigate`, `screenshot`, `get_html`, `load_all`, `search_text`, `run_steps`, `fill_form`, `ask_page`, `list_images`, `view_images`, `view_hidden`, `list_tabs`, `check_links`, `inspect_request`, `list_requests`, `get_request`, 켜 두면 Recon 도구 `resend_request`·`endpoint_map`·`check_security_headers`·`get_storage`·`search_sources`·`get_source`·`list_sockets`·`get_frames`·`compare_access` …)를 내 Chrome에서 쓰게 하는 MCP 서버입니다.

```
Claude Code / Codex ─(MCP stdio)─> mcp-bridge ─(127.0.0.1 WebSocket + 토큰)─> 사이드 패널 ─> 채팅과 같은 도구
```

## 연결하기

준비물은 세 가지입니다.

- **Palinurus 확장이 Chrome에 설치되어 있을 것.** 아직이면 [README의 설치](../README.ko.md#1-설치)부터 하세요. 그때 받은 저장소 폴더를 아래에서 그대로 씁니다.
- **Node.js 22.18 이상.** 터미널에서 `node -v`로 확인합니다. 이 버전부터 브릿지의 TypeScript를 바로 실행하므로 빌드 단계가 없습니다.
- 저장소 최상위에서 `npm install`을 한 번 실행했을 것(확장을 빌드할 때 이미 했습니다. 브릿지 의존성도 함께 설치됩니다).

### 1. 확장에서 MCP 연결 켜기

사이드 패널 → **설정** → **기능과 연동**을 열고, 맨 아래 **개발자·외부 연동**을 펼친 뒤 **MCP 연결 (Claude Code · Codex)** 을 켭니다(기본은 꺼짐). 페어링 토큰이 만들어지고, 그 아래에 토큰이 채워진 Claude Code용 명령 한 줄과 Codex용 설정이 나옵니다. 화면에는 토큰이 가려져 보이지만 **복사**를 누르면 실제 토큰이 들어갑니다. 포트는 바꾸지 않으면 18741입니다(그림의 포트는 예시입니다).

![설정 → 기능과 연동 맨 아래의 개발자·외부 연동을 펼쳐 MCP 연결을 켜고 토큰이 채워진 명령을 복사하는 화면](images/features/ko/mcp-setup.png)

### 2. 클라이언트에 등록하기

**Claude Code**: 1단계 화면의 명령 줄을 **복사**해 터미널에 붙이고, 경로만 저장소를 받은 실제 위치로 바꿔 실행합니다. 직접 적는다면 아래와 같고, `<토큰>`은 설정의 페어링 토큰입니다.

macOS · Linux

```bash
claude mcp add palinurus --scope user -e PALINURUS_TOKEN=<토큰> -e PALINURUS_PORT=18741 -- node /path/to/palinurus/mcp-bridge/src/index.ts
```

Windows (PowerShell)

```powershell
claude mcp add palinurus --scope user -e PALINURUS_TOKEN=<토큰> -e PALINURUS_PORT=18741 -- node C:\path\to\palinurus\mcp-bridge\src\index.ts
```

이 방법은 토큰을 Claude Code의 사용자 설정에 저장하므로 환경 변수를 따로 만들 필요가 없고, 어느 프로젝트에서든 쓸 수 있습니다. 등록한 뒤 Claude Code를 새로 시작하세요.

> **Claude 데스크톱 앱 안의 터미널에서 실행해 잘 안 되면** 운영체제의 터미널(Windows는 PowerShell)을 직접 열어 같은 명령을 실행하세요. 등록한 뒤에는 앱을 완전히 끄고 다시 켭니다.

<details>
<summary>프로젝트의 <code>.mcp.json</code>에 두기 (토큰은 환경 변수로)</summary>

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

`${PALINURUS_TOKEN}`은 Claude Code가 환경 변수에서 채웁니다. 그래서 토큰 없이 파일을 저장소에 올릴 수 있습니다. macOS · Linux는 `~/.zshrc`에 `export PALINURUS_TOKEN=…`을 넣고, Windows는 PowerShell에서 `setx PALINURUS_TOKEN "…"`을 실행합니다.

환경 변수는 **그 뒤에 새로 시작한 프로그램만** 봅니다. 터미널을 새로 열고 거기서 Claude Code를 시작하세요. 이미 켜져 있던 터미널이나 앱(Claude 데스크톱 앱과 그 안의 터미널 포함)은 새 값을 받지 못해 Palinurus 도구가 나타나지 않습니다. Windows에서 앱을 다시 켜도 안 되면 로그아웃했다가 다시 로그인하세요.

</details>

**Codex**: `~/.codex/config.toml`

```toml
[mcp_servers.palinurus]
command = "node"
args = ["/path/to/palinurus/mcp-bridge/src/index.ts"]
# 결제·삭제·전송 클릭은 사이드 패널에서 답할 때까지 기다립니다. Codex 기본값은 60초입니다.
tool_timeout_sec = 600

[mcp_servers.palinurus.env]
PALINURUS_TOKEN = "<설정 → 기능과 연동 → MCP 연결의 토큰>"
PALINURUS_PORT = "18741"
```

Windows에서는 경로의 `\`를 `\\`로 적거나 `/`로 적습니다. 토큰을 파일 대신 셸 환경 변수로 두려면 `env` 표에서 빼고 `[mcp_servers.palinurus]` 아래에 `env_vars = ["PALINURUS_TOKEN"]`을 넣으세요. `codex mcp add palinurus --env PALINURUS_TOKEN=<토큰> -- node /path/to/palinurus/mcp-bridge/src/index.ts`로도 같은 항목이 만들어집니다(`tool_timeout_sec`는 직접 추가).

### 3. 연결 확인하기

Chrome에서 **사이드 패널을 열어 둔 채로** 클라이언트를 실행합니다. 연결되면 패널 위쪽 **MCP** 버튼에 초록 점이 켜지고, 설정의 상태가 **연결됨**으로 바뀝니다. 그 아래 **연결 로그**에는 어느 클라이언트가 어느 탭에서 무엇을 했는지와 걸린 시간·결과가 남습니다. 클라이언트에 "지금 탭의 제목을 알려줘"처럼 시켜 보세요.

![연결되면 패널의 MCP 버튼에 초록 점이 켜지고 상태가 연결됨으로 바뀐 화면](images/features/ko/mcp-connected.png)

### 연결이 안 될 때

| 보이는 것 | 할 일 |
|---|---|
| 설정에 MCP 연결이 없다 | **설정 → 기능과 연동** 맨 아래의 **개발자·외부 연동**이 접혀 있습니다. 눌러서 펼치세요. |
| 패널이 계속 "브릿지를 기다리는 중" | 클라이언트가 브릿지를 띄우지 못했습니다. 클라이언트를 새로 시작했는지, `claude mcp list`에 palinurus가 연결됨으로 나오는지, 경로가 실제 `mcp-bridge/src/index.ts`인지, `node -v`가 22.18 이상인지, 포트가 양쪽 같은지 확인하세요. |
| 클라이언트에 Palinurus 도구가 없다 | 토큰이 브릿지에 전달되지 않았습니다. `.mcp.json`과 환경 변수로 등록했다면 터미널을 새로 열어 거기서 클라이언트를 시작하거나, 위의 `claude mcp add … -e PALINURUS_TOKEN=<토큰>` 방식으로 바꾸세요. |
| "브릿지의 토큰이 다릅니다" | 설정의 토큰을 다시 복사해 클라이언트 설정에 넣고 클라이언트를 다시 시작하세요. **새 토큰**을 눌렀다면 모든 클라이언트에서 바꿔야 합니다. |
| 되다가 끊긴다 | 사이드 패널을 닫으면 끊깁니다. 패널을 다시 열면 이어집니다. |

## 터미널에서 바로 쓰기

클라이언트를 직접 등록하는 대신, 이미 쓰는 AI 명령줄 도구를 **사이드 패널의 터미널 탭에서** 바로 실행할 수 있습니다. 터미널은 선택 기능이고 기본은 꺼져 있습니다. 도구는 Palinurus가 이미 연결된 채로 켜지므로 토큰을 복사할 필요가 없습니다.

이를 위해 작은 로컬 프로그램인 **헬퍼**(`palinurus-helper`)가 필요합니다. 헬퍼는 도구를 실행하고, 그 화면을 패널에 전달하고, 브라우저 도구를 도구에 내줍니다. 내 컴퓨터 안에서만 돌며, Palinurus는 서버를 운영하지 않습니다.

1. **헬퍼 설치** (macOS). 터미널에 붙여 넣으세요.

   ```bash
   curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh
   ```

   내 Mac에 맞는 헬퍼를 받고, SHA-256 체크섬을 릴리스의 `SHA256SUMS`와 대조하고, 유효한 서명이 없으면(Apple Silicon에는 필요) 내 Mac에서 ad-hoc 서명을 한 뒤 Chrome에 등록합니다. `curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh -s -- --uninstall`로 헬퍼와 등록을 지웁니다(작업 공간 폴더, `workspaces.json`, 감사 로그는 남깁니다).
2. **터미널 켜기**: 설정 → **터미널 (베타)** → **사이드 패널 터미널 탭 켜기**. Chrome이 확장이 기본 앱과 통신해도 되는지 묻습니다. 선택 권한인 `nativeMessaging`이며, 이때 처음 요청하고 이 기능에만 씁니다. 헬퍼가 없어도 다른 기능은 그대로 동작합니다.
3. **작업 공간 고르기.** 작업 공간은 폴더 하나이고, 각각 자기 모드와 기억·업무를 가지며 서로 섞이지 않습니다. 설정 → 터미널 → **작업 공간**에서 폴더를 추가한 뒤, 터미널 탭에서 작업 공간, 에이전트, 보기 방식(**백그라운드**: 에이전트의 탭을 접힌 탭 그룹에 둠, **보기**: 작업 중인 탭을 앞에 띄움)을 고릅니다.

   | | 비서 모드 | 개발자 모드 |
   |---|---|---|
   | 폴더 | 아무 폴더. 비서가 쓰는 규칙, 기억, 업무가 들어감 | 내 프로젝트 폴더. 파일을 추가하지 않음 |
   | 개인 정보 카드 | 켬 | 끔 |
   | 네트워크·콘솔 원문 도구 | 쓸 때마다 확인 | 켬 |
   | 셸 | 매번 확인 | 도구 자체 승인대로 |
   | 에이전트 | Claude Code | Claude Code, Codex(실험) |

4. **일 시키기.** Claude Code는 이번 세션에만 자동으로 연결되고, 직접 등록해 둔 다른 MCP는 그대로입니다. **Codex**는 실험이며 개발자 모드에서만 됩니다. 같은 방식으로 연결되지만 권한 규칙은 대신 설정해 주지 않습니다. 승인을 건너뛰는 모드로는 도구를 절대 켜지 않습니다.

사이드 패널을 닫아도 도구는 멈추지 않습니다. 패널이 닫힌 동안의 브라우저 호출은 기다리고, 툴바 배지에 `!`가 뜨며, 패널을 다시 열면 이어집니다. **끝내기** 버튼이나 Chrome 종료가 모든 것을 멈춥니다. 브라우저 도구의 규칙은 다른 곳과 같습니다. AI 탭, 사이트 제한, 위험한 클릭 앞의 허용/거부입니다. 이 모든 동작은 값 없이 로컬 감사 로그에 남습니다. 한 번에 활성 세션은 하나입니다.

## 바깥 IDE에서 `palinurus-helper mcp` 쓰기

패널이 아닌 편집기나 터미널도 `mcp-bridge/` 대신 같은 헬퍼를 MCP 서버로 쓸 수 있습니다. 위 1단계의 토큰과 포트로 `palinurus-helper mcp`(설치 위치 `~/Library/Application Support/Palinurus/bin/palinurus-helper`)를 2단계의 `node …/index.ts` 명령처럼 등록하세요. Node 브리지와 같은 프로토콜([브리지 프로토콜](bridge-protocol.md))을 쓰고, 18741 포트를 함께 쓰며, Node.js가 필요 없습니다.

패널의 터미널 밖에서는 **브라우저 도구만** 쓸 수 있습니다. `Task`와 기억 도구(`task_*`, 작업 공간 기억)와 개인 정보 도구는 그 세션의 작업 공간이 필요하므로, 패널에서 시작한 터미널 세션에서만 있습니다.

## 더 알아보기

**동시에 켜기**: 클라이언트마다 자기 브릿지 프로세스를 띄웁니다. 먼저 뜬 브릿지가 포트를 열어 허브가 되고, 나중에 뜬 브릿지는 포트가 쓰이는 것을 보고 같은 토큰으로 허브에 붙어 중계합니다. 그래서 Claude Code와 Codex(또는 각각 여러 세션)를 한 포트, 한 사이드 패널로 동시에 쓸 수 있습니다. 포트를 가진 클라이언트가 끝나면 다른 브릿지가 1초 안에 넘겨받고 패널이 다시 연결됩니다. 모든 클라이언트에 같은 토큰과 포트를 주세요.

**적용되는 규칙** (채팅과 같음)
- 탭: 채팅 위의 AI 탭(직접 고른 탭, 없으면 첫 호출 때 보고 있던 탭)만 씁니다. `list_tabs`·`switch_tab`·`open_tab`도 그 안에서만 동작합니다. 클라이언트마다 현재 탭과 마지막 스냅샷을 따로 가지므로, `<page_changes>`는 그 클라이언트가 본 페이지 기준입니다.
- 사이트 제한과 링크 점검 스위치(설정 → 사이트 제한).
- 결제·구매·삭제·전송 버튼 클릭(그런 폼에서 Enter 포함)은 **허용 / 거부**를 기다립니다. 막대는 패널의 모든 탭 위에 뜨고 시스템 알림도 옵니다. 거부하면 다시 시도하지 말라는 오류가 클라이언트에 돌아갑니다. 설정 → 에이전트의 "누르기 전에 물어보기"가 채팅과 클라이언트에 함께 적용됩니다.
- `run_steps`와 `fill_form`은 위험한 단계마다 한 번 부를 때처럼 묻고(막대에 단계가 나옵니다), 거부된 단계가 있으면 실행 전체가 거부로 끝납니다. `ask_page`는 모델 연결이 있을 때만 넘기며, 설정 → 모델에서 고른 읽기 모델로 읽습니다.
- 동작 뒤에 CAPTCHA나 봇 확인이 뜨면 패널에 **탭으로 가기** 버튼이 있는 알림과 시스템 알림이 뜨고, 호출은 직접 풀 때까지 최대 10분 기다린 뒤 새 페이지를 돌려주거나 아직 떠 있다고 알립니다. 클라이언트에게는 절대 풀려고 하지 말라고 알립니다.
- 호출은 한 번에 하나씩 실행됩니다. 채팅이나 자동화 실행이 브라우저를 쓰는 동안에는 "busy"로 거절됩니다.
- `web_search`와 `present_table`은 넘기지 않습니다. 웹 검색과 표는 클라이언트가 직접 합니다. `load_all`이 모은 글과 `list_images`의 번호는 클라이언트마다 따로 둡니다. 한 탭의 두 클라이언트는 서로의 것을 보지 못하고, 연결이 끊긴 클라이언트의 것은 지웁니다. 결과는 텍스트이며, `screenshot`(긴 페이지 전체 한 장은 `overview: true`, 긴 페이지는 여러 열로, 다음 장은 `overview_page`, 화면 높이 조각은 `part`/`parts`), `view_images`(고른 이미지를 모은 한 장), `read_file`로 읽은 이미지 파일만 이미지로 돌아갑니다.

**보안**: 브릿지는 127.0.0.1에서만 열리고, 웹페이지 Origin의 WebSocket 연결은 거절합니다. 패널과 각 브릿지는 다른 메시지를 주고받기 전에 양쪽 nonce에 대한 HMAC-SHA256으로 서로 토큰을 아는지 증명합니다. 토큰 자체는 전송되지 않습니다. 따라서 포트를 가로챈 프로그램이 패널을 움직일 수 없고, 웹페이지가 패널인 척할 수도 없습니다. Chrome이 쉬는 서비스 워커를 멈추기 때문에 사이드 패널이 열려 있는 동안만 동작합니다. 설정에서 **새 토큰**을 누르면 모든 클라이언트 설정의 토큰을 바꿔야 합니다.
