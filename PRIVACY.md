# Privacy Policy

_Last updated: 2026-12-15_ · [한국어는 아래에 있습니다](#개인정보처리방침)

Palinurus is a Chrome extension that lets an AI model **you choose** read and operate your browser tabs, run test cases, and translate pages and images. The extension's developer runs **no server** for it: no account, no analytics, no advertising, and no data is sent to the developer.

## What the extension handles, and where it goes

Data leaves your computer only when you use a feature that needs it, and only to the services you set up:

| Data | When | Sent to |
|---|---|---|
| Text and structure of the page, screenshots of the tab, the page's network requests (headers and bodies, with cookies, authorization headers and token-like values hidden unless you opened that site up in Settings) and its JavaScript errors | You ask the AI something in Chat, run an automation case, or an MCP client calls a tool | The model server you configured |
| Text you select, files you attach, files the AI reads from a folder you connected | You use those features | The model server you configured; with your approval, a file the AI uploads goes to the site you are on |
| Page text and images to translate | You turn on translation | In Auto (default), page text tries Chrome's on-device built-in translator first and sends paragraphs it cannot translate (and images) to the model server you configured; in Chrome built-in mode nothing is sent to the model server; in Connected model mode all text and images go to the model server you configured |
| Search queries | The AI's web search (when turned on) | The search engine selected in Settings (Google in a background tab, a SearXNG server, or the Brave Search API). Google runs in a background tab of your own signed-in Chrome, so your normal Google settings apply and queries can enter your Google search history (can be turned off in Settings) |
| The site's cookies and local/session storage, the scripts it loaded, its WebSocket and server-sent event messages (secret-looking values hidden unless you opened that site up) | You turned on the optional Recon tools (off by default) and the AI or an MCP client uses them | The model server you configured, or the MCP client |
| A recorded request, changed and sent again, optionally with the cookies of an identity you captured | Recon tools are on and the AI or an MCP client resends a request; anything but GET/HEAD/OPTIONS waits for your approval | Only the same site the request was recorded on, within your site limit |
| A saved login or other saved value | You press fill, or the AI fills it while the vault is unlocked (a locked vault is opened only by you) | Only the field on a site you allowed for that value |
| Results of tool calls | The MCP connection is turned on and a local MCP client (e.g. Claude Code, Codex) calls a tool, or you use the optional terminal and the AI tool you started there calls a tool | That client or AI tool on your computer, which may pass them to its own AI provider |
| What you type in the optional terminal, and what the AI tool prints | You turn on the terminal (off by default) and run an AI command-line tool you already use | That tool on your computer, which may send it to **its own** AI provider under that provider's terms. Palinurus does not send it anywhere |

**The model server is your choice.** With a local model (Ollama, LM Studio, llama.cpp, …) the data stays on your computer or network. With an API provider (OpenAI, Anthropic, Google Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral, …) the data is sent to that company and handled under **its** privacy policy and terms; you supply your own API key.

## What is stored on your computer

Settings (including the API keys you enter), quick prompts, automation cases, recent run history with screenshots, a translation cache, and access handles to folders you connect are stored in Chrome's local extension storage on this device. They are not synced and are not sent to the developer. Removing the extension deletes them.

Up to 50 recent chats are saved locally on disk in Chrome's extension storage (`chrome.storage.local`) so you can reopen past conversations. When a chat is saved, passwords and secret values are masked, screenshots are omitted, and long page/web snapshots are trimmed; you can delete any saved chat at any time from the chat list. The active side panel's in-progress state is also kept in Chrome's in-memory session storage (`chrome.storage.session`) while the browser is open.
If you save an identity profile (name, birth date, mobile number) for identity-verification forms, it is stored only on this device, encrypted with your vault passphrase. It is written into a verification form only on the sites you allow, when you press the fill button or approve the request; the AI model is given the profile's label, never its values. It is excluded from settings backups.

If you save logins (ID and password) or other values such as tokens, e-mail addresses or addresses, they are kept in the same vault: encrypted on this device with AES-256-GCM under a key derived from your passphrase (PBKDF2-SHA256). While the vault is unlocked the key is kept only in memory, and it is forgotten when you lock it, after the auto-lock time, or when the browser closes. A saved value is filled only on the sites you set for it. When the AI needs a saved login and the vault is locked, it asks you to unlock it in the side panel; only you can type the passphrase. The AI model is given the entry's label, never the ID or password. The vault is never part of settings backups.

If you use the Recon tools to capture an identity (the cookies and authorization header of an account you are signed in to, for comparing what two accounts can see on a site you test), it is kept only in memory (`chrome.storage.session`), never written to disk or to backups, and is gone when the browser closes. The AI model and MCP clients get only its name; its values are sent only to the site it was captured on.

A project folder granted read and write access can receive text, edited files and session captures. For direct link downloads the panel requests confirmation and fetches a public HTTPS link from the current site without credentials. Files you save in a project remain on disk after the session ends.

## The optional terminal and the local helper

When you select Chat in a supported terminal session (protected Codex or a Claude Code session with a known session ID), the helper reads recent structured messages from that session’s local Codex or Claude Code transcript. Only the requesting panel receives user and assistant text and task state. The panel keeps this view in memory and does not add it to recent chats. The CLI controls its own transcript storage. Messages you send through this view go to that CLI just like terminal input.

The terminal is off by default. When you turn it on, Chrome asks for the optional `nativeMessaging` permission, and the extension talks to the **helper**, a small program you install on your computer (`install.sh`, from our public GitHub repository). The helper runs the AI command-line tool you chose and passes its screen to the side panel. It does not download or run remote code, and the extension cannot give it a command string, only an id.

- **Stays on your computer.** The helper, your workspaces (folders you pick), the tasks and history database, and the audit log are all on your computer. **Nothing is sent to Palinurus's own servers (there are none).**
- **The AI tool's provider.** What the AI tool you started receives, and the results of the browser tools it calls, **may be sent to the AI provider that tool uses**, under that provider's privacy policy. This is the same principle as the "Results of tool calls" row above.
- **Personal info cards.** They are encrypted in the vault. The list (label, group, kind) is stored unencrypted so it can be shown while the vault is locked. Only items you marked as visible to the AI have their values passed to the AI, and a value that was filled can reach the AI through later page reads.
- **Audit log.** The helper keeps a local log of what the tool did (what happened, when, in which session and workspace). It records no page contents and no values.

Removing the extension does not remove the helper: run `curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh -s -- --uninstall`. Your workspace folders, `workspaces.json` and the audit log are kept until you delete them.

## What the extension does not do

- It does not sell or share data with third parties beyond the services you configure.
- It does not use data for advertising, credit decisions, or any purpose unrelated to the features above.
- It does not load or run code from remote servers.

## Permissions

Chrome permissions are used only for the features above: reading and controlling the tab you ask about (`debugger`, `scripting`, `tabs`, `tabGroups`, `<all_urls>`), the side panel, local storage, right-click menu entries, notifications (a test run finished, or a local MCP client asks for a risky click), removing the `Origin` header on the extension's own requests to local model servers and setting `Referer` when downloading images for translation (`declarativeNetRequest`), and checking which address a web search page was fetched from so pages on your local network are never returned, and reading the HTTP status of a test run's start page (`webRequest`). The optional `nativeMessaging` permission is requested only when you turn on the terminal, to talk to the helper you installed.

## Contact

Questions about this policy: open an issue at [github.com/m-kim77/palinurus/issues](https://github.com/m-kim77/palinurus/issues).

Changes to this policy will be published at this address with a new date.

---

# 개인정보처리방침

_최종 수정: 2026-12-15_

Palinurus는 **사용자가 고른** AI 모델이 브라우저 탭을 읽고 조작하고, 테스트 케이스를 실행하고, 페이지와 이미지를 번역하게 해 주는 크롬 확장 프로그램입니다. 개발자는 이 확장을 위한 **서버를 운영하지 않습니다.** 계정, 분석 도구, 광고가 없으며 어떤 데이터도 개발자에게 전송되지 않습니다.

## 다루는 데이터와 전송 대상

데이터는 사용자가 그 데이터가 필요한 기능을 쓸 때만, 사용자가 설정한 서비스로만 나갑니다.

| 데이터 | 언제 | 전송 대상 |
|---|---|---|
| 페이지의 글과 구조, 탭 스크린샷, 페이지의 네트워크 요청(헤더·본문, 쿠키·인증 헤더·토큰 같은 값은 설정에서 그 사이트를 열어 두지 않은 한 가림), JavaScript 오류 | 채팅에서 AI에게 묻거나, 자동화 케이스를 실행하거나, MCP 클라이언트가 도구를 호출할 때 | 사용자가 설정한 모델 서버 |
| 선택한 글, 첨부한 파일, 연결한 폴더에서 AI가 읽은 파일 | 해당 기능을 쓸 때 | 사용자가 설정한 모델 서버. AI가 올리는 파일은 사용자가 허용한 경우에만 현재 사이트로 전송 |
| 번역할 페이지 글과 이미지 | 번역을 켰을 때 | 자동 모드(기본)에서는 페이지 글을 Chrome 기기 내 내장 번역으로 먼저 시도하고, 번역하지 못한 문단(및 이미지)만 사용자가 설정한 모델 서버로 전송합니다. Chrome 내장 전용 모드에서는 모델 서버로 보내지 않으며, 연결한 모델 모드에서는 모든 글과 이미지를 설정한 모델 서버로 전송합니다 |
| 검색어 | AI의 웹 검색(켰을 때) | 설정에서 고른 검색 엔진(Google 백그라운드 탭, SearXNG 서버, Brave Search API). Google 검색은 사용자가 로그인한 Chrome의 백그라운드 탭에서 실행되므로 평소 Google 설정이 적용되며 검색어가 Google 검색 기록에 남을 수 있습니다(설정에서 끌 수 있음) |
| 사이트의 쿠키와 로컬·세션 저장소, 사이트가 불러온 스크립트, WebSocket·서버 전송 이벤트 메시지(비밀값으로 보이는 값은 그 사이트를 열어 두지 않은 한 가림) | 선택 기능인 Recon 도구(기본 꺼짐)를 켜고 AI나 MCP 클라이언트가 그 도구를 쓸 때 | 사용자가 설정한 모델 서버 또는 MCP 클라이언트 |
| 기록된 요청을 고쳐 다시 보낸 것(사용자가 캡처한 계정의 쿠키를 붙일 수 있음) | Recon 도구를 켜고 AI나 MCP 클라이언트가 요청을 다시 보낼 때. GET/HEAD/OPTIONS 외에는 사용자 승인 후에만 전송 | 요청이 기록된 같은 사이트로만, 사이트 제한 안에서 |
| 저장한 로그인이나 저장한 값 | 채우기 버튼을 누를 때, 또는 보관함이 열려 있는 동안 AI가 채울 때(잠긴 보관함은 사용자만 열 수 있음) | 그 값에 허용한 사이트의 입력란으로만 |
| 도구 실행 결과 | MCP 연결을 켜고 로컬 MCP 클라이언트(예: Claude Code, Codex)가 도구를 호출할 때, 또는 선택 기능인 터미널에서 시작한 AI 도구가 도구를 호출할 때 | 사용자 컴퓨터의 해당 클라이언트나 AI 도구(그 도구가 자신의 AI 제공자에게 전달할 수 있음) |
| 선택 기능인 터미널에 입력한 글, AI 도구가 출력한 글 | 터미널을 켜고(기본 꺼짐) 이미 쓰는 AI 명령줄 도구를 실행할 때 | 사용자 컴퓨터의 그 도구(그 도구가 **자신의** AI 제공자에게 그 제공자의 약관에 따라 보낼 수 있음). Palinurus는 어디로도 보내지 않습니다 |

**모델 서버는 사용자가 고릅니다.** 로컬 모델(Ollama, LM Studio, llama.cpp 등)을 쓰면 데이터는 사용자 컴퓨터나 네트워크 밖으로 나가지 않습니다. API 제공자(OpenAI, Anthropic, Google Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral 등)를 쓰면 데이터가 그 회사로 전송되며 **그 회사의** 개인정보처리방침과 약관이 적용됩니다. API 키는 사용자가 직접 입력합니다.

## 사용자 컴퓨터에 저장되는 것

설정(입력한 API 키 포함), 빠른 프롬프트, 자동화 케이스, 스크린샷이 포함된 최근 실행 기록, 번역 캐시, 연결한 폴더의 접근 권한은 이 기기의 Chrome 확장 저장소에만 저장됩니다. 동기화되지 않으며 개발자에게 전송되지 않습니다. 확장을 삭제하면 함께 지워집니다.

최근 채팅은 최대 50개까지 이 기기의 디스크(`chrome.storage.local`)에 저장되어 이전 대화를 다시 열 수 있습니다. 저장할 때 비밀번호 등 민감한 값은 가려지고 스크린샷은 제외되며 긴 페이지·웹 본문은 줄여 저장합니다. 저장된 대화는 채팅의 대화 목록에서 언제든지 삭제할 수 있습니다. 진행 중인 현재 패널의 임시 상태는 브라우저가 열려 있는 동안 메모리 전용 세션 저장소(`chrome.storage.session`)에 유지됩니다.
본인확인 창에 쓸 본인정보 프로필(이름·생년월일·휴대폰 번호)을 저장하면, 이 기기에만 보관함 암호로 암호화되어 저장됩니다. 허용한 사이트의 본인확인 창에서, 채우기 버튼을 누르거나 요청을 승인했을 때만 입력됩니다. AI 모델에는 프로필 이름만 전달되고 값은 전달되지 않습니다. 설정 백업에도 포함되지 않습니다.

로그인(아이디·비밀번호)이나 토큰, 이메일, 주소 같은 값을 저장하면 같은 보관함에 들어갑니다. 보관함 암호에서 만든 키(PBKDF2-SHA256)로 AES-256-GCM 암호화되어 이 기기에만 저장됩니다. 보관함이 열려 있는 동안 키는 메모리에만 있고, 잠그거나 자동 잠금 시간이 지나거나 브라우저를 닫으면 지워집니다. 저장한 값은 그 값에 지정한 사이트에서만 입력됩니다. AI가 저장한 로그인이 필요한데 보관함이 잠겨 있으면 사이드 패널에서 열어 달라고 요청하며, 보관함 암호는 사용자만 입력할 수 있습니다. AI 모델에는 항목 이름만 전달되고 아이디나 비밀번호는 전달되지 않습니다. 보관함은 설정 백업에 들어가지 않습니다.

Recon 도구로 계정 정보(테스트하는 사이트에서 두 계정이 볼 수 있는 것을 비교하려고, 로그인된 계정의 쿠키와 인증 헤더를 캡처한 것)를 저장하면 메모리 전용 저장소(`chrome.storage.session`)에만 보관되고, 디스크나 백업에 쓰이지 않으며 브라우저를 닫으면 사라집니다. AI 모델과 MCP 클라이언트에는 이름만 전달되고, 값은 캡처한 사이트로만 전송됩니다.

## 선택 기능: 터미널과 로컬 헬퍼

보호된 Codex 세션이나 시작할 때 대화 ID를 지정한 Claude Code 세션에서 **대화**를 열면 헬퍼가 해당 CLI의 로컬 기록에서 최근 질문과 답변, 작업 상태를 읽어 요청한 패널에만 전달합니다. 패널은 이를 메모리에만 보관하며 최근 채팅에 추가하지 않습니다. 원래 기록은 각 CLI가 관리합니다. **대화 입력**만 제공하는 경우에는 대화 파일을 읽지 않습니다. 두 화면에서 보낸 메시지는 터미널 입력과 같이 해당 CLI에 전달됩니다.

터미널은 기본 꺼짐입니다. 켜면 Chrome이 선택 권한 `nativeMessaging`을 묻고, 확장은 사용자가 컴퓨터에 설치한 작은 프로그램인 **헬퍼**와 통신합니다(`install.sh`, 공개 GitHub 저장소). 헬퍼는 사용자가 고른 AI 명령줄 도구를 실행하고 그 화면을 사이드 패널에 전달합니다. 원격 코드를 받거나 실행하지 않으며, 확장은 헬퍼에 명령 문자열이 아니라 id만 보낼 수 있습니다.

- **사용자 컴퓨터 안에 있는 것.** 헬퍼, 작업 공간(사용자가 고른 폴더), 업무·이력 DB, 감사 로그는 모두 사용자 컴퓨터에 있습니다. **Palinurus 자체 서버로는 아무것도 보내지 않습니다(서버가 없습니다).**
- **AI 도구의 제공자.** 사용자가 시작한 AI 도구가 받는 내용과 그 도구가 부른 브라우저 도구의 반환값은 **그 도구가 쓰는 AI 제공자에게 전송될 수 있으며**, 그 제공자의 개인정보처리방침이 적용됩니다. 위 "도구 실행 결과" 행과 같은 원칙입니다.
- **개인 정보 카드.** 볼트 안에서 암호화됩니다. 목록(라벨, 그룹, 종류)은 보관함이 잠겨 있어도 보이도록 암호화하지 않고 저장합니다. AI에게 보이도록 켠 항목만 값이 AI에 전달되며, 채운 값이 이후 페이지 읽기로 AI에 전달될 수 있습니다.
- **감사 로그.** 헬퍼는 도구가 한 일(무슨 일이, 언제, 어느 세션·작업 공간에서)을 로컬 로그로 남깁니다. 페이지 내용과 값은 기록하지 않습니다.

확장을 삭제해도 헬퍼는 지워지지 않습니다. `curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh -s -- --uninstall`을 실행하세요. 작업 공간 폴더, `workspaces.json`, 감사 로그는 직접 지울 때까지 남습니다.

## 하지 않는 것

- 사용자가 설정한 서비스 외의 제3자에게 데이터를 판매하거나 공유하지 않습니다.
- 데이터를 광고, 신용 평가 등 위 기능과 관계없는 목적에 사용하지 않습니다.
- 원격 서버의 코드를 불러오거나 실행하지 않습니다.

## 권한

Chrome 권한은 위 기능에만 사용합니다. 사용자가 요청한 탭을 읽고 조작(`debugger`, `scripting`, `tabs`, `tabGroups`, `<all_urls>`), 사이드 패널, 로컬 저장소, 오른쪽 클릭 메뉴, 알림(테스트 실행이 끝났을 때, 로컬 MCP 클라이언트가 위험한 클릭을 요청할 때), 로컬 모델 서버로 보내는 확장 자신의 요청에서 `Origin` 헤더 제거와 번역할 이미지를 받을 때 `Referer` 설정(`declarativeNetRequest`), 웹 검색으로 읽은 페이지의 접속 주소를 확인해 사용자의 내부 네트워크 페이지가 결과로 나오지 않게 하고 자동화 실행의 시작 페이지 HTTP 상태를 읽는 데(`webRequest`) 씁니다. 선택 권한 `nativeMessaging`은 터미널을 켤 때만 요청하며, 설치한 헬퍼와 통신하는 데 씁니다.

## 문의

이 방침에 관한 문의: [github.com/m-kim77/palinurus/issues](https://github.com/m-kim77/palinurus/issues)에 이슈를 남겨 주세요.

방침이 바뀌면 이 주소에 새 날짜와 함께 게시합니다.
