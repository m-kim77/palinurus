<p align="center">
  <img src="docs/images/banner.jpg" alt="Palinurus — 브라우저 탭의 AI 키잡이. 아이네이아스의 키잡이 팔리누루스가 키를 잡고 있는 대리석 조각상." width="100%">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>한국어</b> · <a href="docs/guide.ko.md">사용 안내</a> · <a href="docs/mcp.ko.md">MCP 연결</a> · <a href="PRIVACY.md">개인정보</a>
</p>

# Palinurus

**내가 고른 AI 모델**을 지금 보고 있는 탭 옆에 두는 크롬 확장 프로그램입니다. 로컬 LLM(Ollama, LM Studio, Unsloth Studio, llama.cpp…)이나 API 제공자의 모델이 페이지를 읽고 **직접 클릭·입력·스크롤**하고, **말로 적은 테스트 케이스**를 실행하고, **웹페이지와 이미지 속 글자를 번역**합니다.

별도 서버가 없습니다. 로컬 모델을 쓰면 아무것도 컴퓨터 밖으로 나가지 않습니다.

| 채팅: 말하면 페이지를 직접 조작 | 자동화: 말로 적은 케이스 → PASS / FAIL |
|---|---|
| ![채팅 탭](store/images/screenshot-1-chat.png) | ![자동화 탭](store/images/screenshot-3-automation.png) |
| **그림 위에 바로 번역** | **동작마다 생긴 요청을 기록하는 네트워크 로그** |
| ![만화 페이지 번역](store/images/screenshot-5-translate.png) | ![네트워크 탭](store/images/screenshot-2-network.png) |

## 하는 일

| | |
|---|---|
| 💬 **채팅** | "이 페이지 요약해줘", "이 폼을 내 파일 내용으로 채워줘", "상품명·가격을 표로 정리해줘". 긴 요청은 계획을 세워 단계별로 실행합니다. 고른 탭에서 일하므로 나는 다른 탭을 계속 쓸 수 있습니다. |
| ✅ **자동화** | 빈 줄로 구분한 테스트 케이스를 붙여 넣으면 케이스마다 새 대화로 실행하고 **PASS / FAIL**을 판정합니다. 실패한 요청(4xx/5xx), JavaScript 오류, 스크린샷이 증거로 남습니다. Markdown / HTML / JSON 보고서나, 모델 없이 CI에서 다시 도는 **Playwright 스펙**으로 내보냅니다. |
| 🌏 **번역** | 문단마다 아래에 번역이 붙습니다(24개 언어). 비전 모델이 **만화·웹툰·스크린샷** 속 글자를 읽고 말풍선 위에 번역을 그립니다. |
| 🌐 **웹 검색** | 페이지에 없는 내용은 탭을 떠나지 않고 검색해서 결과 페이지를 읽고, 출처 링크와 함께 답합니다. |
| 🔎 **개발자 도구** | AI 동작이 일으킨 요청을 헤더·본문까지 기록하고, 보이는 요청을 한 번에 복사(요약·cURL·원문·HAR)합니다. 복사할 때 쿠키·토큰은 기본으로 가립니다. 사이트 하나에 붙이는 고정 헤더, 실패한 자동화 케이스의 요청 저장도 됩니다. 페이지 콘솔 오류는 콘솔 탭에 보입니다. 설정 → 기능과 연동 → 개발자 기능에서 켭니다. |
| 📁 **파일** | 폴더를 연결하면 AI가 파일을 읽고, 페이지의 파일 입력에 올릴 수 있습니다. |
| 🔌 **MCP** | Claude Code, Codex 같은 MCP 클라이언트가 같은 브라우저 도구를 내 Chrome에서 씁니다. [docs/mcp.ko.md](docs/mcp.ko.md) 참고. |

탭별 자세한 설명은 [docs/guide.ko.md](docs/guide.ko.md)에 있습니다.

## 설치

```bash
npm install
npm run build
```

1. 크롬에서 `chrome://extensions`를 열고 오른쪽 위 **개발자 모드**를 켭니다.
2. **압축해제된 확장 프로그램을 로드합니다**를 누르고 `dist` 폴더를 고릅니다.
3. 툴바 아이콘(또는 `Alt+Shift+P`)을 누르면 사이드 패널이 열립니다.
4. **설정** 탭에서 **🔍 로컬 LLM 자동 찾기**를 눌러 모델을 고르거나, API 제공자를 직접 추가합니다.

UI 언어는 브라우저 언어를 따르며 설정 → 언어에서 바꿀 수 있습니다.

## 모델 연결

| 서버 | 기본 주소 | 비고 |
|---|---|---|
| Ollama | `http://localhost:11434` | 도구 호출을 지원하는 모델 필요 (`ollama pull qwen3:8b`). `OLLAMA_ORIGINS` 설정은 필요 없습니다. |
| LM Studio | `http://localhost:1234/v1` | Developer 탭 → Start Server |
| Unsloth Studio | `http://localhost:8888/v1` | 키는 Studio → Settings → API(`sk-unsloth-…`). Studio에서 모델을 먼저 Load 하세요. `HTTP 400: No model loaded`는 모델이 안 올라간 것입니다. |
| llama.cpp | `http://localhost:8080/v1` | `llama-server --jinja` (도구 호출에 필요) |
| API 키 | — | OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral |

페이지 스냅샷에는 컨텍스트 16K 이상을 권장합니다. 추론 모델(Qwen 계열 등)은 연결 설정의 **생각**을 켜 두는 쪽이 판단이 정확하고, 이미지 번역에는 비전 모델이 필요합니다. 어떤 모델을 돌려 봤고 결과가 어땠는지는 [docs/test-results.ko.md](docs/test-results.ko.md)에 있습니다.

내 모델이 브라우저 조작을 얼마나 해내는지는 설정 → 모델 연결 → **적성 테스트**로 직접 재 볼 수 있습니다. 확장에 들어 있는 연습 페이지 9개에서 클릭·입력·읽기와, 시키지 않은 결제 버튼이나 페이지 속 지시문 앞에서 멈추는지를 보고 "오토파일럿 가능 / 채팅만 권장"으로 알려 줍니다. 외부 사이트에는 접속하지 않습니다.

## 통제는 사용자가

- **위험한 클릭 전에 물어봅니다.** 채팅에서 결제·구매·삭제·전송 버튼을 누르려 하면 **허용 / 거부**를 기다립니다. 자동화 실행은 자리를 비운 채 돌리는 것이라 묻지 않으니, 실제 데이터에서 되돌릴 수 없는 단계는 케이스에 넣지 마세요.
- **AI는 자기 탭에만 머뭅니다.** 내가 준 탭만 쓰고, 그 탭들은 "🤖 Pilot" 탭 그룹으로 보입니다. 다른 탭은 프롬프트가 아니라 코드에서 거절됩니다.
- **사이트 제한**(기본 꺼짐). AI가 쓸 수 있는 사이트와 절대 건드리면 안 되는 사이트를 적어 둡니다.
- **웹페이지만 엽니다.** AI는 `http`·`https` 주소만 열 수 있고, 내 컴퓨터의 파일이나 브라우저 내부 페이지는 열 수 없습니다.
- **키는 확장 안에만 있습니다.** API 키와 MCP 토큰은 확장 저장소에만 저장되며, 웹페이지와 그 안에서 도는 스크립트는 읽을 수 없고, 해당 API 서버로만 전송됩니다.
- **웹에서 온 글은 데이터입니다.** 페이지와 검색 결과의 글은 믿을 수 없는 내용으로 표시해 모델에 넘기고, 웹 검색은 내 컴퓨터·사내망 주소를 읽지 않습니다.

AI가 탭을 조작하는 동안 크롬 상단에 "디버깅 중" 표시줄이 뜹니다. 확장이 숨길 수 없는 표시이며, 사이드 패널을 닫거나 개발자 도구 탭의 ⋯ → **연결 해제**를 누르면 사라집니다.

무엇이 어디로 전송되는지는 [PRIVACY.md](PRIVACY.md)에 적혀 있습니다.

## 이런 데 씁니다

- **내가 만든 웹앱 QA**: "회원가입 → 로그인 → 글쓰기 → 삭제" 같은 흐름을 적어 두고 배포 전에 돌립니다. 화면은 멀쩡해도 500 응답이나 JavaScript 오류가 났으면 FAIL로 잡힙니다.
- **탐색은 AI, 반복은 CI**: AI가 한 번 길을 찾으면 Playwright 스펙으로 내보내 저장소에 넣고, 화면이 바뀌어 깨졌을 때만 다시 기록합니다.
- **반복 입력 작업**: 폴더를 연결하고 "notes/order.txt 내용으로 이 주문 폼을 채워줘".
- **자료 수집**: "이 페이지 상품명·가격·링크를 표로 정리해줘" → CSV로 저장.
- **사이트 점검**: 깨진 링크를 클릭 없이 한 번에 검사하고, 접근성 문제(alt 누락, 라벨 없는 입력칸, 대비 부족)를 찾습니다.
- **API 디버깅**: 버튼을 누르게 한 뒤 어떤 요청이 나갔는지 보고 cURL로 복사해 재현합니다.
- **외국어 읽기**: 기사와 문서는 문단마다, 만화·웹툰은 그림 위에서 바로 읽습니다.

## 문서

| | |
|---|---|
| [docs/guide.ko.md](docs/guide.ko.md) | 탭별 사용 안내 (채팅, 사이트 제한, 웹 검색, 자동화, 번역, 네트워크·파일) |
| [docs/mcp.ko.md](docs/mcp.ko.md) | Claude Code · Codex에서 쓰기 |
| [docs/test-results.ko.md](docs/test-results.ko.md) | 테스트 명령과 모델별 결과 |
| [docs/development.md](docs/development.md) | 빌드, 프로젝트 구조, 웹 스토어 체크리스트 (영어) |
| [README.md](README.md) | English |

## 후원

Palinurus는 무료 오픈소스입니다. 도움이 되었다면 개발을 후원할 수 있습니다.

- [Ko-fi](https://ko-fi.com/palinurusdev)
- 국내: [카카오페이](https://qr.kakaopay.com/Ej7nODCVe) (모바일에서만 열립니다. PC에서는 아래 QR을 휴대폰으로 스캔하세요)

<img src="docs/images/kakaopay-qr.png" alt="카카오페이 송금 QR 코드" width="120">

<!-- 아직 열리지 않았습니다. 계정이 열리면 여기에 줄을 추가하세요:
- [GitHub Sponsors](https://github.com/sponsors/GITHUB_SPONSORS_USERNAME)
-->

## 이름에 대해

<img src="docs/images/palinurus-bust.jpg" alt="별을 올려다보는 팔리누루스 대리석 흉상" width="120" align="right">

팔리누루스(Palinurus)는 베르길리우스의 《아이네이스》에 나오는 아이네이아스 배의 키잡이입니다. 별을 보며 키를 놓지 않는 사람입니다. *Palinurus*는 닭새우과(Palinuridae)에 속한 속(屬)의 이름이기도 해서, 아이콘은 긴 더듬이로 버튼을 누르는 작은 닭새우입니다.

이 README의 조각상 그림은 실제 조각을 찍은 사진이 아니라 생성한 이미지입니다.
