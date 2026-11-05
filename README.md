# Browser Pilot

A Chrome extension that lets a **local LLM** (Ollama, LM Studio, Unsloth Studio, llama.cpp…) read the current tab and **click, type, and scroll** on it.
The network requests each action triggers are recorded Burp Suite–style.

## Features

- **Side panel chat**: ask in plain language, e.g. "fill in this form" or "summarize this page"
- **Understands pages without screenshots**: the page is turned into a list of numbered elements (`[3] button "Log in"`) for the model. Small text-only models work too. Screenshots can be added as an option for vision models.
- **Trusted mouse/keyboard input**: uses the Chrome DevTools Protocol, so it also works on sites that ignore synthetic events
- **Network log (Burp style)**: request/response headers and bodies, grouped by AI action, HAR export, cURL copy
- **Easy model connection**: auto-detects local servers, presets for Ollama / LM Studio / Unsloth / llama.cpp / vLLM, plus API-key providers (OpenAI, Anthropic, Gemini, OpenRouter)
- **Local folders and files**: connect a folder so the AI can list and read its files, or drag and drop files into the chat
- **Works in the background, on the tab you pick**: by default the AI uses the tab you are looking at; pick a tab in the dropdown under the model selector and the AI only sees and controls that tab, while you keep using other tabs or apps. Input goes straight into the page (your mouse and keyboard stay free), links that would open a new tab open in the AI's tab instead, and pop-up dialogs are answered so a run never gets stuck (confirmations are cancelled unless you ask the AI to go ahead)

While the AI controls a tab, Chrome shows a "Browser Pilot started debugging this browser" bar. Extensions can't hide it; it goes away when you close the side panel or press **연결 해제** (disconnect) on the Network tab.

## Install (development)

```bash
npm install
npm run build
```

1. Open `chrome://extensions` → turn on **Developer mode**
2. Click **Load unpacked** → select the `dist` folder
3. Click the toolbar icon (or press `Alt+Shift+P`) to open the side panel
4. **Settings** tab → click **Auto-detect local LLMs**, then pick a model

During development, `npm run dev` rebuilds on file changes; then press the reload button on `chrome://extensions`.

## Connecting a model

| Server | Default URL | Notes |
|---|---|---|
| Ollama | `http://localhost:11434` | You need a model that supports tool calling, e.g. `ollama pull qwen3:8b` |
| LM Studio | `http://localhost:1234/v1` | Developer tab → Start Server |
| Unsloth Studio | `http://localhost:8888/v1` | Settings → API to get a key (`sk-unsloth-…`) |
| llama.cpp | `http://localhost:8080/v1` | `llama-server --jinja` (needed for tool calling) |

For Ollama, the extension handles the Origin header automatically, so you don't need to set `OLLAMA_ORIGINS`.
For page snapshots, a context window of 16K or more (`num_ctx`) is recommended.

## Tests

```bash
npm test                 # unit tests (provider conversion, snapshot, history pruning, …)
npm run test:e2e         # loads the real extension in Chromium + mock LLM, end to end
npm run test:real        # same, against a local Ollama model (OLLAMA_MODEL=qwen3:8b)
REAL_SITES=1 THINK=1 npx playwright test real-sites   # real websites (Wikipedia, Naver, httpbin, HN, GitHub) with a real model
npm run test:chrome      # installed Google Chrome: real side panel, picked tab working in a hidden background tab
LLM=1 npm run test:chrome                        # + real sites with a real model, in a background tab
SCREENSHOTS=1 npx playwright test screenshots   # UI screenshots → screenshots/
```

`test:chrome` shows a Chrome window for a minute or two (side panels and hidden background tabs only exist in a visible browser), so run it when you're not using the computer. It uses a throwaway profile, not your own.

## Tested models

Results from November 2026.

| Test | Model | Result |
|---|---|---|
| Unit + e2e (`npm test`, `npm run test:e2e`) | Built-in mock LLM (OpenAI-compatible, scripted replies) | 17/17 and 14/14. Checks the extension itself (snapshots, clicks, typing, network log, files, tab picker, dialogs), not model quality |
| Real websites (`real-sites`) | Ollama `qwen3:8b` (8.2B, Q4_K_M), `num_ctx` 16384, thinking on | Wikipedia, Naver, httpbin form and GitHub passed every run. Hacker News passed 6 of 8 runs; the failures were the model's choices (clicking the link next to the right one, or telling the user to click instead of clicking). 15–90 s per task |
| Same, thinking off | Ollama `qwen3:8b` | 3/5 (Wikipedia and Hacker News failed). Thinking is therefore on by default for new Ollama connections |
| Installed Google Chrome (`LLM=1 npm run test:chrome`) | Ollama `qwen3:8b`, thinking on | httpbin form and Naver search done in a hidden background tab, user's tab never switched: passed |

Test machine: Apple M5 Max, 128 GB RAM, macOS 26.7 · Ollama 0.40.14 · Google Chrome 156 · Playwright 1.64 (Chrome for Testing 156).

Not yet tried with a real model: LM Studio, Unsloth Studio, llama.cpp server, vLLM, OpenAI, Anthropic, Gemini, OpenRouter, and vision models (screenshots). Their request/response formats are covered by unit tests and the OpenAI-compatible path by the mock server, but how well those models drive the browser is untested. Bigger models should make fewer wrong choices than an 8B model.

## Project layout

```
src/background.ts            service worker (open side panel, Origin header rule)
src/lib/providers/           Ollama / OpenAI-compatible / Anthropic adapters, auto-detect
src/lib/browser/injected.ts  page snapshot, element lookup (injected into the page)
src/lib/browser/actions.ts   click / type / scroll / navigate (CDP Input)
src/lib/browser/dialogs.ts   answers alert / confirm / "leave page?" dialogs during a run
src/lib/browser/network.ts   network log, HAR
src/lib/agent/               agent loop, tool definitions, history pruning
src/lib/files/store.ts       connected folders (File System Access API)
src/sidepanel/               React UI
```

## Chrome Web Store release checklist

- [ ] `npm run zip` → upload `browser-pilot.zip`
- [ ] Privacy policy URL (required): page content, network logs, and files are sent only to the model server the user chooses; nothing goes to a developer server
- [ ] Permission justifications: `debugger` (input events, network log), `<all_urls>` (read and control the page the user asks about), `scripting`, `sidePanel`, `storage`, `tabs`, `declarativeNetRequest` (local LLM Origin header)
- [ ] Screenshots (1280×800 or 640×400) and a 128px icon (`public/icons/icon128.png`)
