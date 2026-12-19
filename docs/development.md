# Development

[← README](../README.md)

## Build

```bash
npm install
npm run build      # dist/
npm run dev        # rebuild on file changes; then press reload on chrome://extensions
npm run icons      # public/icons/*.png from the SVG sources
npm run zip        # palinurus.zip for the Chrome Web Store
```

## Tests

```bash
npm test                 # unit tests (provider conversion, snapshot, history pruning, automation parsing, …)
npm run test:e2e         # loads the real extension in Chromium + mock LLM, end to end (extension + automation tab)
npm run test:bridge      # MCP bridge (node:test): token handshake, refused tokens and origins, two clients on one port, hub takeover
npm run test:real        # same, against a local Ollama model (OLLAMA_MODEL=qwen3:8b)
REAL_SITES=1 THINK=1 npx playwright test real-sites   # real websites (Wikipedia, Naver, httpbin, HN, GitHub) with a real model
REAL_SITES=1 npx playwright test navigation-input      # regression: three logins in a row on saucedemo.com with the built-in mock model (no model needed)
QA=1 npx playwright test qa-bugs                      # QA benchmark: a "Test Mall" with 6 planted bugs, served buggy and clean; every case must be judged FAIL / PASS
QA=1 npx playwright test automation-real              # the Automation tab itself on the Test Mall, with a real model
REAL_APPS=1 npx playwright test real-apps             # the Automation tab on public QA practice sites (saucedemo.com, the-internet.herokuapp.com)
REPLAY_DIR=<folder> npx playwright test --config=tests/e2e/replay.config.ts   # replay exported Playwright specs without a model (REPORT_DIR=<folder> makes real-apps save them)
# Any suite against an OpenAI-compatible server (Unsloth Studio, llama.cpp, vLLM, LM Studio):
REAL_LLM=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=sk-unsloth-… MODEL=unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_XL npx playwright test real-llm
EXT_DIR=/path/to/other-build npx playwright test --output=test-results-dev   # test another build while dist is in use (separate output dir: two runs sharing test-results corrupt each other's traces)
npm run test:chrome      # installed Google Chrome: real side panel, picked tab working in a hidden background tab
LLM=1 npm run test:chrome                        # + real sites with a real model, in a background tab
SCREENSHOTS=1 npx playwright test screenshots   # UI screenshots → screenshots/
# Translation with a real vision model: a drawn comic page and a 720×5000 webtoon strip (TRANSLATE_SITE=1 adds ja.wikipedia.org):
TRANSLATE=1 PROVIDER=openai BASE_URL=http://localhost:1234/v1 MODEL=google/gemma-4-12b-qat SHOT_DIR=/tmp npx playwright test real-translate
# Web search against the real engines (sends a dozen searches) and with a real model:
REAL_WEB=1 npx playwright test real-web
REAL_WEB_LLM=1 PROVIDER=openai BASE_URL=http://localhost:1234/v1 MODEL=google/gemma-4-12b-qat THINK=0 npx playwright test real-web-llm
```

`test:chrome` shows a Chrome window for a minute or two (side panels and hidden background tabs only exist in a visible browser), so run it when you're not using the computer. It uses a throwaway profile, not your own.

Results with real models are in [test-results.md](test-results.md).

## Project layout

```
src/background.ts            service worker (open side panel, Origin header rule, translation menus/shortcut/always-on sites)
src/lib/providers/           Ollama / OpenAI-compatible / Anthropic adapters, auto-detect
src/lib/browser/injected.ts  page snapshot, element lookup (injected into the page)
src/lib/browser/actions.ts   click / type / scroll / navigate (CDP Input)
src/lib/browser/dialogs.ts   answers alert / confirm / "leave page?" dialogs during a run
src/lib/browser/newtabs.ts   tabs a page opens: kept in the background and added to the chat's tabs (automation: loaded in its tab)
src/lib/browser/console.ts   page JavaScript errors / console.error (CDP Runtime + Log), reported to the model
src/lib/browser/network.ts   network log, HAR, request inspection for the model
src/lib/agent/               agent loop, tool definitions, history pruning, prompt builder
src/lib/agent/batch.ts       automation runs: test cases → PASS/FAIL + collected errors → Markdown/JSON
src/lib/agent/split.ts       long chat requests: plan, then one fresh conversation per step with notes carried forward
src/lib/files/store.ts       connected folders (File System Access API)
src/lib/web/                 web search: engines and result parsers, page reader (HTML → text), fetch without cookies, private-address check, Google in a background tab, the web_search tool
src/lib/translate/           translation: prompts and tolerant parsers, image pieces and bubble finding, model queue + cache (service worker), pixel download/capture
src/translate/               translation content script (built as dist/translate.js, injected on demand): paragraphs, image overlay, selection card
src/sidepanel/               React UI (chat, automation, translate, network, files, settings)
src/lib/bridge/              the side panel's end of the MCP bridge: WebSocket link with the token handshake, tools offered to MCP clients
mcp-bridge/                  MCP server for Claude Code / Codex (stdio ↔ WebSocket hub or relay on 127.0.0.1); see docs/mcp.md
```

## Chrome Web Store release checklist

- [ ] `npm run zip` → upload `palinurus.zip`
- [ ] Privacy policy URL (required): publish [PRIVACY.md](../PRIVACY.md) at a public address (this repository is private) and paste that URL; in the Privacy tab, declare website content and the other data types it lists
- [ ] Permission justifications: `debugger` (input events, network log, page errors), `<all_urls>` (read and control the page the user asks about, link checks), `scripting`, `sidePanel`, `storage`, `unlimitedStorage` (run history with screenshots), `contextMenus` (right-click → ask about the selection, translate), `notifications` (run-finished notice), `tabs`, `tabGroups` (keeps the tabs the AI works in together in one labelled tab group), `declarativeNetRequest` (local LLM Origin header; Referer for image downloads during image translation), `webRequest` (web search: see which address the extension's own page reads connected to, so pages on the user's local network are never returned); optional `nativeMessaging` (asked only when the user turns on Terminal in Settings and revoked when it is turned off: talks to the helper the user installs from this repository, which runs the AI CLI the user picks in a folder the user picks; the extension sends it ids, never command strings, and nothing leaves the computer). The dashboard refuses to publish until this one is filled in too, under the Privacy practices tab
- [ ] Screenshots (1280×800 or 640×400) and a 128px icon (`public/icons/icon128.png`)
