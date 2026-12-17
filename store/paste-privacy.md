# 개인정보 보호 탭에 붙여넣을 내용 (화면 순서대로)

각 칸은 1,000자 제한입니다. 아래 코드 블록 안의 글만 복사하세요.

## 단일 목적 설명 (474자)

```
Palinurus is an AI assistant for the browser tab the user is on: an AI model the user chooses (local or an API provider) reads the current tab and operates it (click, type, scroll) on the user's request. Its features are uses of that one ability: answering questions about the page, filling forms, running the user's plain-language test cases on their web app (with the network requests and errors the actions caused as evidence), and translating the page's text and images.
```

## sidePanel 사용 근거 (158자)

```
The whole interface (chat, automation, translation, network log, settings) is in Chrome's side panel, so the user can watch the page while the AI works on it.
```

## storage 사용 근거 (240자)

```
Saves the user's settings (model connections, including the API keys they enter), quick prompts, test cases, recent run history and the translation cache in local extension storage on this device. Nothing is synced or sent to the developer.
```

## tabs 사용 근거 (363자)

```
Shows which tab the AI is working on and gives the model the URL and title of the tabs the user handed to it. On the user's request it opens, switches and closes those tabs (for example a background tab for a link the AI must follow, or for reading a web search result page). Also used to capture the visible tab when translating images that cannot be downloaded.
```

## scripting 사용 근거 (277자)

```
Runs the extension's own packaged functions and its packaged translate.js in the tab the user asks about: reading the page structure as text for the model, checking field values for test cases, and drawing translations on the page. No remote or generated code is ever injected.
```

## debugger 사용 근거 (856자)

```
The AI's clicks, typing, key presses and scrolling are sent as trusted input with the Chrome DevTools Protocol (Input domain), so they work on sites that ignore synthetic events and in a background tab without moving the user's mouse. The same connection records the page's network requests and JavaScript errors for the Network log and for test verdicts (Network domain), answers JavaScript dialogs so a run does not hang (Page.handleJavaScriptDialog), and takes screenshots for vision models (Page.captureScreenshot). When the user turns on the optional Intercept or Recon tools, it also holds the requests the user chose for editing (Fetch domain) and reads the site's cookies (Network domain). It is attached only to the tabs the user gave the AI and detached when the side panel closes; Chrome shows its "started debugging this browser" bar meanwhile.
```

## declarativeNetRequest 사용 근거 (442자)

```
Two narrow header rules that match only this extension's own requests (initiatorDomains is the extension's ID): removing the Origin header on requests to the user's local model server (Ollama and LM Studio reject chrome-extension:// origins), and setting the page's Referer while downloading an image the user asked to translate (sites block downloads without it; this rule is a session rule removed right after). No other traffic is changed.
```

## unlimitedStorage 사용 근거 (241자)

```
Automation run history keeps a screenshot of every test case that did not pass, and the translation cache keeps translated page and image text. Together these exceed the default storage quota. Everything stays in local storage on the device.
```

## contextMenus 사용 근거 (170자)

```
Right-click entries: "Ask Palinurus about <selection>", "Open Palinurus", "Translate selection", "Translate this image", and turning page or image translation on and off.
```

## notifications 사용 근거 (260자)

```
A system notification summarizes the result when a test run finishes, so the user can leave a long run unattended. When an optional local MCP client asks for a risky click (pay, delete, send), a notification asks the user to Allow or Deny it in the side panel.
```

## webRequest 사용 근거 (313자)

```
Read-only, non-blocking observation. For the AI's web search it checks the IP address a result page was actually loaded from, so a page that resolves to a local or private network address (DNS rebinding) is never read and passed to the model. For automation runs it reads the HTTP status of the test's start page.
```

## tabGroups 사용 근거 (192자)

```
The tabs the AI may use are shown as a "🤖 Pilot" tab group. The user drags a tab into or out of the group to give it to the AI or take it away. The group is removed when the side panel closes.
```

## 호스트 권한 사용 근거 (411자)

```
The user can ask the AI to read and operate whatever site they are on (their own web app under test, a form, an article or comic to translate), so the sites cannot be known in advance. Access is used only on the tabs the user gives the AI, for the model server and search engine the user configured, and for images the user asks to translate. An optional site limit in Settings restricts the AI to listed sites.
```

## 사용자 데이터 사용 — 체크할 것

- 체크: 개인 식별 정보, 인증 정보, 웹 기록, 사용자 활동, 웹사이트 콘텐츠
- 체크 안 함: 건강 정보, 금융 및 결제 정보, 개인적인 커뮤니케이션, 위치
- 아래 확인란 3개: 모두 체크

## 개인정보처리방침 URL

```
https://github.com/m-kim77/palinurus/blob/main/PRIVACY.md
```
