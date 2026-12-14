# Chrome 웹 스토어 개발자 대시보드 입력 내용

대시보드의 각 탭에 그대로 복사해 붙이면 됩니다. 심사자가 읽는 칸은 영어로 적었습니다.

- 업로드할 파일: `palinurus.zip` (저장소 루트, `npm run zip`으로 생성)
- 이미지: `store/images/` 폴더

---

## 1. 패키지 (Package)

**새 항목(New item)** → `palinurus.zip` 업로드.
이후 버전은 `public/manifest.json`의 `version`을 올린 뒤 다시 zip을 만들어 **새 패키지 업로드(Upload new package)**로 올립니다.

---

## 2. 스토어 등록정보 (Store listing)

### 설명 (Description)

> 요약(Summary)은 manifest의 `description`이 자동으로 들어갑니다.

```
Palinurus puts an AI model you choose next to your current tab. It reads the page, clicks, types and scrolls for you, runs test cases written in plain language, and translates pages and the text inside images.

USE YOUR OWN MODEL
• Run a model on your own computer with a local model server. Palinurus finds it automatically, and nothing leaves your computer.
• Or connect a cloud AI service with your own API key.

WHAT IT DOES
• Chat about the current page: "summarize this page", "fill in this form", "list the products with prices as a table".
• Works in the background on the tab you pick, while you keep using other tabs.
• Automation: paste test cases in plain language; the AI runs them one by one and judges PASS/FAIL, with failed requests, JavaScript errors and screenshots as evidence. Export Markdown/HTML reports or a Playwright spec.
• Network log of every request an AI action caused: headers, bodies, HAR export, cURL copy.
• Translates pages in place into 24 languages, and translates the text in comics, webtoons and screenshots right on the picture.
• Web search with source links, a link checker and an accessibility audit.
• Saved logins and personal details in an encrypted vault (your passphrase), filled only on the sites you set. The AI model gets their names, never the values.
• Optional MCP connection (off by default): an AI app on your computer can use the same tools in the tabs you give it.
• Optional terminal (off by default): run an AI command-line tool you already use, right in the side panel.
• Optional Recon tools for authorized testing of your own sites (off by default): resend a recorded request with changes, compare what a second account or no login gets back, read cookies, storage and the scripts a page loaded.

YOU STAY IN CONTROL
• By default, clicks on pay, buy, delete or send wait for your Allow. You choose how much the AI may do on its own; password and card forms and resends that change data are always asked about.
• The AI only uses the tabs you give it. An optional site limit restricts it to sites you list.

PRIVACY
No account, no analytics, no developer server. Page content goes only to the model server you configure. With a local model it stays on your computer.

NOTE
While the AI controls a tab, Chrome shows a "Palinurus started debugging this browser" bar. Chrome shows this for every extension that sends input through the debugger API. It disappears when you close the side panel.

────────────

Palinurus는 사용자가 고른 AI 모델이 현재 탭을 읽고 클릭·입력·스크롤하게 해 주고, 자연어로 쓴 테스트 케이스를 실행하며, 페이지와 이미지 속 글자를 번역합니다.

• 내 컴퓨터에서 돌리는 로컬 모델이나, 내 API 키로 연결하는 클라우드 모델 중에서 선택
• 현재 페이지 요약, 폼 입력, 표 추출을 채팅으로 요청
• 자동화 탭: 자연어 테스트 케이스를 실행해 PASS/FAIL 판정, 실패 요청·JS 오류·스크린샷을 증거로 남기고 Playwright 스크립트로 내보내기
• 네트워크 로그(헤더·본문, HAR, cURL)
• 페이지 번역(24개 언어)과 만화·웹툰·스크린샷 이미지 번역
• 로그인·본인정보는 사용자 암호로 암호화한 보관함에 저장, 지정한 사이트에서만 입력(AI 모델에는 값이 가지 않음)
• 선택 기능(기본 꺼짐): 이미 쓰는 AI 명령줄 도구를 사이드 패널 터미널에서 실행, 로컬 MCP 클라이언트 연결, 내 사이트의 승인된 보안 테스트용 Recon 도구
• 기본값에서는 결제·구매·삭제·전송 클릭 전에 사용자 확인. 비밀번호·카드 양식과 데이터를 바꾸는 재전송은 항상 확인
• 계정·분석 도구·개발자 서버 없음. 데이터는 사용자가 설정한 모델 서버로만 전송

AI가 탭을 조작하는 동안 Chrome이 "Palinurus에서 이 브라우저를 디버깅하기 시작했습니다" 알림줄을 띄웁니다. 디버거 API를 쓰는 모든 확장에 Chrome이 표시하는 것이며, 사이드 패널을 닫으면 사라집니다.
```

### 나머지 칸

| 칸 | 값 |
|---|---|
| 카테고리 (Category) | **Developer Tools** |
| 언어 (Language) | **English** (설명 아래에 한국어도 들어 있음) |
| 스토어 아이콘 (Store icon, 128×128) | `public/icons/icon128.png` |
| 스크린샷 (Screenshots, 1280×800) | `store/images/screenshot-*.png` (최대 5장) |
| 작은 홍보 타일 (Small promo tile, 440×280) | `store/images/promo-small-440x280.png` |
| 홈페이지 URL / 지원 URL | `https://github.com/m-kim77/palinurus` / `https://github.com/m-kim77/palinurus/issues` |
| 공식 URL (Official URL) | 비워 둠 (확인된 도메인이 없음) |
| 성인용 콘텐츠 (Mature content) | 아니요 |

---

## 3. 개인정보 보호 관행 (Privacy practices)

### 단일 목적 (Single purpose)

```
Palinurus is an AI assistant for the browser tab the user is on: an AI model the user chooses (local or an API provider) reads the current tab and operates it (click, type, scroll) on the user's request. Its features are uses of that one ability: answering questions about the page, filling forms, running the user's plain-language test cases on their web app (with the network requests and errors the actions caused as evidence), and translating the page's text and images.
```

### 권한별 사용 이유 (Permission justification)

**sidePanel**
```
The whole interface (chat, automation, translation, network log, settings) is in Chrome's side panel, so the user can watch the page while the AI works on it.
```

**storage**
```
Saves the user's settings (model connections, including the API keys they enter), quick prompts, test cases, recent run history and the translation cache in local extension storage on this device. Nothing is synced or sent to the developer.
```

**unlimitedStorage**
```
Automation run history keeps a screenshot of every test case that did not pass, and the translation cache keeps translated page and image text. Together these exceed the default storage quota. Everything stays in local storage on the device.
```

**tabs**
```
Shows which tab the AI is working on and gives the model the URL and title of the tabs the user handed to it. On the user's request it opens, switches and closes those tabs (for example a background tab for a link the AI must follow, or for reading a web search result page). Also used to capture the visible tab when translating images that cannot be downloaded.
```

**tabGroups**
```
The tabs the AI may use are shown as a "🤖 Pilot" tab group. The user drags a tab into or out of the group to give it to the AI or take it away. The group is removed when the side panel closes.
```

**scripting**
```
Runs the extension's own packaged functions and its packaged translate.js in the tab the user asks about: reading the page structure as text for the model, checking field values for test cases, and drawing translations on the page. No remote or generated code is ever injected.
```

**debugger**
```
The AI's clicks, typing, key presses and scrolling are sent as trusted input with the Chrome DevTools Protocol (Input domain), so they work on sites that ignore synthetic events and in a background tab without moving the user's mouse. The same connection records the page's network requests and JavaScript errors for the Network log and for test verdicts (Network domain), answers JavaScript dialogs so a run does not hang (Page.handleJavaScriptDialog), and takes screenshots for vision models (Page.captureScreenshot). When the user turns on the optional Intercept or Recon tools, it also holds the requests the user chose for editing (Fetch domain) and reads the site's cookies (Network domain). It is attached only to the tabs the user gave the AI and detached when the side panel closes; Chrome shows its "started debugging this browser" bar meanwhile.
```

**declarativeNetRequest**
```
Two narrow header rules that match only this extension's own requests (initiatorDomains is the extension's ID): removing the Origin header on requests to the user's local model server (Ollama and LM Studio reject chrome-extension:// origins), and setting the page's Referer while downloading an image the user asked to translate (sites block downloads without it; this rule is a session rule removed right after). No other traffic is changed.
```

**webRequest**
```
Read-only, non-blocking observation. For the AI's web search it checks the IP address a result page was actually loaded from, so a page that resolves to a local or private network address (DNS rebinding) is never read and passed to the model. For automation runs it reads the HTTP status of the test's start page.
```

**contextMenus**
```
Right-click entries: "Ask Palinurus about <selection>", "Open Palinurus", "Translate selection", "Translate this image", and turning page or image translation on and off.
```

**notifications**
```
A system notification summarizes the result when a test run finishes, so the user can leave a long run unattended. When an optional local MCP client asks for a risky click (pay, delete, send), a notification asks the user to Allow or Deny it in the side panel.
```

**nativeMessaging (optional permission)**
```
Talks to a small local helper program the user installed, to run the AI command-line tool the user chose in the side panel's terminal. It is requested only when the user turns the optional terminal on (off by default); without it every other feature works unchanged.
```

**호스트 권한 (Host permission: `<all_urls>`)**
```
The user can ask the AI to read and operate whatever site they are on (their own web app under test, a form, an article or comic to translate), so the sites cannot be known in advance. Access is used only on the tabs the user gives the AI, for the model server and search engine the user configured, and for images the user asks to translate. An optional site limit in Settings restricts the AI to listed sites.
```

### 원격 코드 (Remote code)

**아니요, 원격 코드를 사용하지 않습니다 (No, I am not using remote code)** 선택.

### 데이터 사용 (Data usage)

아래 5개에 체크합니다. 데이터는 사용자가 설정한 모델 서버(로컬이면 사용자 컴퓨터)로만 갑니다.

| 항목 | 체크 | 이유 |
|---|---|---|
| Personally identifiable information | ☑ | 사용자가 저장한 본인정보 프로필(이름·생년월일·휴대폰)과 로그인 아이디를 이 기기에 암호화해 두고, 지정한 사이트의 입력란에만 넣음 |
| Health information | ☐ | |
| Financial and payment information | ☐ | |
| Authentication information | ☑ | 사용자가 입력한 API 키를 고른 제공자에게 보냄. 저장한 비밀번호를 지정한 사이트에 입력. Recon에서 캡처한 계정 쿠키를 같은 사이트로만 보냄 |
| Personal communications | ☐ | |
| Location | ☐ | |
| Web history | ☑ | AI에게 맡긴 탭의 URL·제목을 모델에 보냄 |
| User activity | ☑ | 네트워크 로그(페이지 요청 기록)를 모델에 보냄 |
| Website content | ☑ | 페이지 글·구조·스크린샷을 모델에 보냄 |

그리고 아래 3개 확인란에 모두 체크합니다.
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

### 개인정보처리방침 URL (Privacy policy URL)

```
https://github.com/m-kim77/palinurus/blob/main/PRIVACY.md
```

> 저장소가 공개라서 별도 gist 없이 이 파일을 그대로 씁니다. `PRIVACY.md`를 푸시한 뒤에 제출하세요.

---

## 4. 배포 (Distribution)

| 칸 | 값 |
|---|---|
| 결제 (Payments) | 무료 (Free of charge) |
| 공개 범위 (Visibility) | **공개 (Public)**. 먼저 지인에게만 보여주려면 **링크가 있는 사용자만 (Unlisted)** |
| 지역 (Regions) | 모든 지역 (All regions) |

---

## 5. 테스트 안내 (Test instructions)

사용자 이름·비밀번호 칸은 비워 둡니다.

```
No account is needed. Palinurus needs an AI model; a free Google Gemini API key is enough:

1. Get a free key at https://aistudio.google.com/apikey (any Google account).
2. Click the Palinurus toolbar icon (or press Alt+Shift+P) to open the side panel. Settings tab → "+ Add manually…" dropdown → "Google Gemini" (under "API key"). Paste the key, press "Load", pick a Gemini Flash model from the list, and press "Save". Make sure it is selected in the model menu at the top of the Chat tab.
   (If Ollama or LM Studio runs locally, "Find local LLM servers" detects it instead.)
3. Chat tab: open any article and ask "Summarize this page in 3 lines". On a page with a form, for example https://httpbin.org/forms/post, ask "Fill in this form with sample data and submit it". Each action the AI takes is listed in the chat.
   While the AI controls the tab, Chrome shows "Palinurus started debugging this browser". This is expected: the debugger API sends trusted mouse and keyboard input. The bar goes away when the side panel is closed.
4. Network tab: shows the requests each AI action caused.
5. Translate tab: on a page in another language press "📄 Translate page".
6. Automation tab: pick "Smoke test" from the examples and press "Run". Each case gets PASS or FAIL.

"MCP connection" in Settings is optional and off by default. It needs a separate local program and is not needed to review the extension.
```

### 심사 메모 (Reviewer Notes)

Reviewer notes 칸에 그대로 붙여 넣습니다.

```
Optional terminal (new). Everything below is off by default and not needed to review the rest of the extension.

1. The terminal is off by default. When the user turns it on in Settings, the extension asks for the optional permission "nativeMessaging". Without it, and without the helper, all other features work as before.
2. What the local native messaging host does: it starts the AI command-line tool the user chose and passes its input and output to the side panel. It does not download or run remote code. The extension cannot send a command string; it sends only a fixed id, and the host itself decides what to run.
3. How it is installed: the user runs install.sh from our public GitHub repository with `curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh`. It downloads the helper from GitHub Releases, verifies its SHA-256 checksum against the release's SHA256SUMS, signs it ad hoc on the user's Mac if it has no valid signature (Apple Silicon requires one), and writes the native messaging registration file to ~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.palinurus.helper.json (which lists only this extension's ID). `install.sh --uninstall` removes both. The host's source code is in the same public repository: https://github.com/m-kim77/palinurus (directory helper/).
4. Without the helper the extension keeps working: only the terminal settings report that the helper is not installed.
```
