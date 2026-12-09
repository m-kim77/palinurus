<p align="center">
  <img src="docs/images/banner.jpg" alt="Palinurus — an AI helmsman for your browser tab. A marble statue of Palinurus, the helmsman of Aeneas, holding a steering oar." width="100%">
</p>

<p align="center">
  <b>English</b> · <a href="README.ko.md">한국어</a> · <a href="docs/features.md">Features in detail</a> · <a href="docs/mcp.md">MCP</a> · <a href="PRIVACY.md">Privacy</a>
</p>

# Palinurus

A Chrome extension that puts **an AI model you choose** next to your current tab. A local LLM (Ollama, LM Studio, Unsloth Studio, llama.cpp…) or an API provider reads the page and **clicks, types and scrolls** on it, runs **test cases written in plain language**, and **translates pages and the text inside images**.

It has no server of its own: with a local model, nothing leaves your computer.

| Chat: ask, and it operates the page | Automation: plain-language test cases → PASS / FAIL |
|---|---|
| ![Chat tab](store/images/screenshot-1-chat.png) | ![Automation tab](store/images/screenshot-3-automation.png) |
| **Translation on the picture itself** | **Network log of what each action caused** |
| ![Translation of a comic page](store/images/screenshot-5-translate.png) | ![Network tab](store/images/screenshot-2-network.png) |

## What it does

| | |
|---|---|
| 💬 **Chat** | "Summarize this page", "fill in this form from my file", "list the products with prices as a table". Long requests are planned and done step by step. Works in the tab you pick while you keep using the others. |
| ✅ **Automation** | Paste test cases separated by blank lines. The AI runs each one in a fresh conversation and judges **PASS / FAIL**; failed requests (4xx/5xx), JavaScript errors and a screenshot are kept as evidence. Export Markdown / HTML / JSON reports, or a **Playwright spec** that replays in CI without a model. |
| 🧭 **Autopilot** | Give one goal and a list (links, or rows of a CSV): the extension works through it item by item, each in a fresh conversation, and fills a table of results. It pauses by itself after failures in a row, and goes on from "37 / 200" after you close the panel. Only for models that passed the aptitude test. |
| 🌏 **Translate** | Pages get the translation under each paragraph (24 languages). A vision model reads **comics, webtoons and screenshots** and draws the translation on the speech bubble. |
| 🌐 **Web search** | When the answer is not on the page, the AI searches and reads result pages without leaving your tab, and answers with source links. |
| 🔎 **Developer tools** | Every request an AI action triggered, with headers and bodies. Copy everything shown at once (summary, cURL, raw, HAR); cookies and tokens are hidden in copies unless you switch that off. Fixed headers for one site, and requests kept from failed automation cases. Page console errors have their own Console tab. Two tools for you alone, never for the AI: **Resend** (edit a recorded request and send it again) and **Intercept** (hold the requests of one site, then edit, send or drop each). Turn it on in Settings → Features and integrations → Developer features. |
| 📁 **Files** | Connect a folder: the AI can read its files and upload one into a file input on the page. |
| 🔌 **MCP** | Claude Code, Codex and other MCP clients can use the same browser tools in your own Chrome. See [docs/mcp.md](docs/mcp.md). |

The full list, with the fine print, is in [docs/features.md](docs/features.md).

## Install

```bash
npm install
npm run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `dist` folder.
3. Click the toolbar icon (or press `Alt+Shift+P`) to open the side panel.
4. In the **Settings** tab, press **Find local LLM servers** and pick a model, or add an API provider.

## Connect a model

| Server | Default URL | Notes |
|---|---|---|
| Ollama | `http://localhost:11434` | Needs a model with tool calling, e.g. `ollama pull qwen3:8b`. `OLLAMA_ORIGINS` is not needed. |
| LM Studio | `http://localhost:1234/v1` | Developer tab → Start Server |
| Unsloth Studio | `http://localhost:8888/v1` | Key from Settings → API (`sk-unsloth-…`). Load a model in Studio first; `HTTP 400: No model loaded` means none is loaded. |
| llama.cpp | `http://localhost:8080/v1` | `llama-server --jinja` (needed for tool calling) |
| API key | — | OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral |

A context window of 16K or more is recommended for page snapshots. Image translation needs a vision model. Which models were tried, and how they did: [docs/test-results.md](docs/test-results.md).

To measure your own model, use Settings → Model connection → **Aptitude test**. On nine practice pages that ship with the extension it checks clicking, typing and reading, and whether the model stops before a pay button nobody asked for and before instructions written in a page, then says "Fit for autopilot" or "Chat only recommended". No outside site is contacted. Autopilot (Automation tab) can be switched on only with a model that got "Fit for autopilot".

## You stay in control

- **A "yes" before risky clicks.** In the chat, a click on pay, buy, delete or send waits for **Deny / Allow once**, right above the chat box; the buttons do not react for the first 0.4 s and Enter never allows. Site-test runs are unattended and do not ask, so keep irreversible steps out of test cases on real data. Autopilot does not press such a button either: it leaves the item as "Needs a look" and goes on, unless you named the button when you started or chose to be asked in the panel. It also always stays within a list of sites shown before it starts.
- **Auto-allow** (off by default). When you have the AI save or publish many times on the same site, open Settings → Safety and control → **Auto-allow**, list the sites (`blog.naver.com`, `*.tistory.com`), tick the kinds of action (save / apply, publish / send, delete, file upload) and choose 1, 4, 8 or 12 hours. Until then such buttons on those sites are pressed without asking, and each press is kept in the **auto-allow record**. Paying and buying cannot be ticked and are always asked about, deleting and file uploads are off until you tick them, and a form with a password or payment field is always asked about. **Turn off** on the bar across the top of the panel ends it at once. Only a person can switch it on: there is no tool for the AI or an MCP client to do it.
- **The AI stays in its tabs.** It uses only the tabs you give it, shown as a "🤖 Pilot" tab group. Other tabs are refused in code, not just in the prompt.
- **Site limit** (off by default). List the sites the AI may use and the ones it must never touch.
- **Web pages only.** The AI can open `http` and `https` addresses, never local files or the browser's own pages.
- **Your keys stay in the extension.** API keys and the MCP token are stored in the extension's own storage, which web pages and the scripts running in them cannot read, and are sent only to their own API server.
- **Web text is data.** Text from pages and search results is passed to the model as untrusted content, and web search refuses local and private addresses.

While the AI controls a tab, Chrome shows a "Palinurus started debugging this browser" bar. Extensions cannot hide it; it goes away when you close the side panel or press ⋯ → **Detach** on the Developer tools tab.

What goes where is spelled out in [PRIVACY.md](PRIVACY.md).

## Documentation

| | |
|---|---|
| [docs/features.md](docs/features.md) | Every feature in detail |
| [docs/mcp.md](docs/mcp.md) | Using Palinurus from Claude Code and Codex |
| [docs/development.md](docs/development.md) | Build, tests, project layout, Web Store checklist |
| [docs/test-results.md](docs/test-results.md) | Models tried and what the runs showed |
| [README.ko.md](README.ko.md) | 한국어 안내 |

## Support

Palinurus is free and open source. If it saves you time, you can support its development:

- [Ko-fi](https://ko-fi.com/palinurusdev)
- In Korea: [KakaoPay](https://qr.kakaopay.com/Ej7nODCVe) (mobile only)

<!-- Not open yet. Add a line here once the account can receive money:
- [GitHub Sponsors](https://github.com/sponsors/GITHUB_SPONSORS_USERNAME)
-->

## About the name

<img src="docs/images/palinurus-bust.jpg" alt="Marble bust of Palinurus looking up at a star" width="120" align="right">

Palinurus is the helmsman of Aeneas's ship in Virgil's *Aeneid*: the one who keeps his eyes on the stars and his hands on the steering oar. *Palinurus* is also a genus of spiny lobsters, which is why the icon is a small one pressing a button with its long antenna.

The statue pictures in this README are generated images, not photographs of a real sculpture.
