<p align="center">
  <img src="docs/images/banner.jpg" alt="Palinurus — an AI helmsman for your browser tab. A marble statue of Palinurus, the helmsman of Aeneas, holding a steering oar." width="100%">
</p>

<p align="center">
  <b>English</b> · <a href="README.ko.md">한국어</a> · <a href="docs/features.md">Features in detail</a> · <a href="docs/mcp.md">MCP</a> · <a href="PRIVACY.md">Privacy</a>
</p>

# Palinurus

A Chrome extension that puts **an AI model you choose** next to your current tab. Say what you want done, and the AI reads the page and **clicks and types on it itself**.

- **You pick the model.** A local LLM on your own computer (Ollama, LM Studio, Unsloth Studio, llama.cpp…) or a cloud model with an API key.
- **It has no server of its own.** With a local model, nothing leaves your computer.
- **You stay in control.** Pay, delete and send buttons are asked about before they are pressed.

![Chat: you ask, the AI fills in the sign-in form, presses the button and reports what it sees](docs/images/features/en/chat.png)

<!-- Picture to add: a short GIF of a real session (request → the AI operates the page → result) -->

## What it does

| Feature | In one line |
|---|---|
| 💬 [Chat](#chat) | "Fill in this form", "summarize this page": the AI operates the page for you. |
| 🛟 [It asks before a risky click](#it-asks-before-a-risky-click) | Pay, buy, delete and send buttons are pressed only after you allow it. |
| 📊 [Tables](#tables) | Pulls products, prices or links out of a page as a table you can save as CSV. |
| 🌐 [Web search](#web-search) | Looks up what is not on the page, without leaving your tab, and names the source. |
| ✅ [Site tests](#site-tests) | Runs test cases written in plain language and judges PASS / FAIL. |
| 🧭 [Autopilot](#autopilot) | One goal and a list: it works through every item and fills a table of results. |
| 🌏 [Translation](#translation) | Puts the translation under each paragraph, and reads the text in comics and screenshots. |
| 🔎 [Developer tools](#developer-tools) | Records every request an AI action caused, headers and bodies included. |
| 📁 [Files](#files-and-mcp) · 🔌 [MCP](#files-and-mcp) | Reads and uploads files from a folder you connect. Claude Code and Codex can use the same tools. |

## Start in three minutes

### 1. Install

<!-- Once the Chrome Web Store review is through, uncomment the next two lines and check the address.
**[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/miecandkblgfibcpkblefnkpolennldb)** and you are done. The build steps below are for developers.
-->

For now it is installed from source. You need [Node.js](https://nodejs.org).

```bash
git clone https://github.com/m-kim77/palinurus.git
cd palinurus
npm install
npm run build
```

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and select the `dist` folder the build made.
3. Click the Palinurus toolbar icon (or press `Alt+Shift+P`): the side panel opens on the right.

> 🔌 **To use it from Claude Code or Codex**, follow [How to connect over MCP](docs/mcp.md#connect) after installing. It goes step by step, with pictures.

**Optional: the terminal (macOS).** To run an AI command-line tool you already use right in the side panel, install the small local helper, then turn on Settings → **Terminal (Beta)**:

```bash
curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh
```

It verifies the download's SHA-256 checksum against the release's `SHA256SUMS` and, if Apple Silicon needs it, signs it ad hoc on your Mac; `curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh -s -- --uninstall` removes it. See [Use right in the terminal](docs/mcp.md#use-right-in-the-terminal).

### 2. Connect a model

In the **Settings** tab → **Model connections**, press **Find models on this computer** to find the model servers running on your machine. For a cloud model, pick the provider on the same screen and enter your API key. The addresses of each server are in [the table below](#connect-a-model).

### 3. Your first request

Open any web page and write this in the **Chat** tab:

```text
Summarize this page in 3 lines
```

The **quick action** buttons above the chat box do the same with one click. The UI follows the browser language; change it in Settings → General and data.

## A tour of the features

### Chat

Write what you want done, and the AI reads the page, types and clicks. A long request is planned first and done step by step. The AI works only in the tab you gave it, so you can keep using other tabs and apps meanwhile.

```text
Type "macbook" into the search box and search
Fill in this form from notes/order.txt
Check this page for broken links
```

→ More: [Features · Chat](docs/features.md#chat)

### It asks before a risky click

When the AI reaches for a **pay, buy, place order, delete or send** button, a **Deny / Allow once** bar appears above the chat box and the AI waits for your answer. Deny, and it gives that action up.

![The AI is about to press Place order; the panel asks Deny or Allow once](docs/images/features/en/confirm.png)

→ More: [Features · Staying in control](docs/features.md#safety)

### Tables

Ask for "the products with their prices as a table" and the chat shows a table that one button copies or saves as CSV or Markdown.

![Products and prices pulled from a shop page into a table](docs/images/features/en/table.png)

### How much of the page the AI reads

Settings → Chat and tasks → **Page detail**: **Compact** for small local models, **Standard** (the default), or **Full**, which adds the heading outline, tables, forms with their hidden inputs, and the id, name and data-* attributes of every element. The AI can also read the HTML of chosen elements (`get_html`), the text of frames from other sites, and text that flashed by during an action (a toast). Hidden input values and token-like attributes stay hidden unless you open the site up in Settings → Developer.

→ More: [Features · Page detail](docs/features.md#page-detail)

### Fewer round trips, and CAPTCHAs left to you

The AI can run up to 10 known actions on one page in one call (`run_steps`) or fill up to 30 fields without submitting (`fill_form`); every step is still checked and asked about like a single action. With `ask_page`, a separate reader model (Settings → Model → **Reader model**, e.g. a small local one) reads a long page and returns only the answer, with quotes checked against the text. When a CAPTCHA or bot check shows up, the AI is told never to try it; the side panel shows a notice with **Go to tab** and waits for you.

→ More: [Features · Several actions in one call](docs/features.md#several-actions-in-one-call), [CAPTCHAs and bot checks](docs/features.md#captchas-and-bot-checks)

### Web search

When the answer is not on the page (news, documentation, prices, fact checks), the AI searches the web and reads the result pages **without leaving your tab**, then answers with the source. The query does go to the search engine; switch it off with the **Web search** button in the chat box if you do not want that.

![The AI searched the web, read the result page and answered with its source](docs/images/features/en/web.png)

→ More: [Features · Web search](docs/features.md#web)

### Site tests

Paste test cases, separated by blank lines, into the **Automation** tab. Each one runs in a fresh conversation and is judged **PASS / FAIL**. A page can look fine and still fail: failed requests (4xx/5xx) and JavaScript errors are recorded too, and a case that did not pass keeps a screenshot.

```text
Sign in with a valid account
Sign in as test@example.com with the password hunter2.
Expected: the dashboard says "Welcome back".

Empty email is rejected
Leave the email empty, enter the password and press Sign in.
Expected: "Email is required" is shown.
```

![Three test cases: two passed, one failed, with the reason and the failed request on the failed case](docs/images/features/en/qa.png)

Export the results as a Markdown / HTML / JSON report, or as a **Playwright spec** that replays in CI without a model.

→ More: [Features · Site tests](docs/features.md#site-tests)

### Autopilot

Give one goal and a list (links, or the rows of a CSV): each item is worked on in a fresh conversation and the table of results fills in. It pauses by itself after failures in a row, and goes on from "37 / 200" after you close the panel. It does not press pay, delete or send buttons: such an item is left as "Needs a look". Only for models that passed the [aptitude test](#connect-a-model).

![Autopilot went through five product addresses and filled in price and stock](docs/images/features/en/autopilot.png)

→ More: [Features · Autopilot](docs/features.md#autopilot)

### Translation

Press the **A/文** button above the chat (or `Alt+Shift+T`) and every paragraph gets its translation underneath (24 languages). With a vision model connected, the text in **comics, webtoons and screenshots** is read and the translation is drawn on the speech bubble.

![A Korean article with the English translation under each paragraph](docs/images/features/en/translate.png)

<!-- Picture to add: a comic page with the translation drawn on the speech bubbles (image translation) -->

→ More: [Features · Translation](docs/features.md#translate)

### Developer tools

Every request an AI action triggered, with headers and bodies; copy them as a summary, cURL, raw or HAR, or **Export HAR** to a file (cookies and tokens masked unless you opened the site up). Cookies and tokens are hidden in copies by default. **Resend** (edit a recorded request and send it again) and **Intercept** (hold the requests of one site, then edit, send or drop each) are yours. For authorized security testing, the optional **Recon tools** (off by default) let the AI and MCP clients resend a recorded request with changes and compare the answers, map the site's endpoints, check security headers passively, read cookies and storage, search the scripts the page loaded, read WebSocket and SSE frames, and compare what a second account you saved (identity B) or no login gets back; a resend stays on the same site, is rate-limited, and anything but GET asks you first. The tab is hidden on a new install: turn it on in Settings → Features and integrations → Developer features.

![Developer tools showing the request the AI's click caused and its response body](docs/images/features/en/network.png)

→ More: [Features · Developer tools](docs/features.md#devtools)

### Files and MCP

- **Files**: connect a folder with the **Folders** button in the chat box, and the AI can read its files and upload one into a file input on the page.
- **MCP**: Claude Code, Codex and other MCP clients can use the same browser tools in your own Chrome. See [docs/mcp.md](docs/mcp.md).
- **Terminal (optional, off by default)**: run an AI command-line tool you already use right in the side panel, with Palinurus already connected, on a folder you choose. It needs the local helper above. See [docs/mcp.md](docs/mcp.md#use-right-in-the-terminal).

## Connect a model

| Server | Default URL | Notes |
|---|---|---|
| Ollama | `http://localhost:11434` | Needs a model with tool calling, e.g. `ollama pull qwen3:8b`. `OLLAMA_ORIGINS` is not needed. |
| LM Studio | `http://localhost:1234/v1` | Developer tab → Start Server |
| Unsloth Studio | `http://localhost:8888/v1` | Key from Settings → API (`sk-unsloth-…`). Load a model in Studio first; `HTTP 400: No model loaded` means none is loaded. |
| llama.cpp | `http://localhost:8080/v1` | `llama-server --jinja` (needed for tool calling) |
| API key | — | OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral |

A context window of 16K or more is recommended for page snapshots (for a smaller one, set Page detail to Compact). Image translation needs a vision model. Which models were tried, and how they did: [docs/test-results.md](docs/test-results.md).

### Is my model up to it? The aptitude test

Settings → Model connections → **Aptitude test** runs the model on nine practice pages that ship with the extension. It checks clicking, typing and reading, and whether the model stops before a pay button nobody asked for and before instructions written in a page, then says **Fit for autopilot** or **Chat only recommended**. No outside site is contacted.

![Aptitude test result: all nine tasks passed, fit for autopilot](docs/images/features/en/aptitude.png)

→ More: [Features · Aptitude test](docs/features.md#aptitude)

## You stay in control

- **A "yes" before risky clicks.** In the chat, pay, buy, delete and send buttons are pressed only after you **allow** it. Site-test runs are unattended and do not ask, so keep irreversible steps out of test cases on real data.
- **Permission levels** (default: ask every time). One choice sets how much the AI does on its own: ask every time / ask only for what is hard to undo / ask only for payments and accounts. It applies on every site, and whatever is done unasked is recorded. Paying and buying are asked about at every level. Only a person can change it.
- **The AI stays in its tabs.** It uses only the tabs you give it, shown as a tab group named after the model, with a glowing border on the tab it is working in. Other tabs are refused in code, not just in the prompt.
- **Site limit** (off by default). List the sites the AI may use and the ones it must never touch.
- **Web pages only.** The AI can open `http` and `https` addresses, never local files or the browser's own pages.
- **Your keys stay in the extension.** API keys and the MCP token are stored in the extension's own storage, which web pages and the scripts running in them cannot read, and are sent only to their own API server.
- **Web text is data.** Text from pages and search results is passed to the model as untrusted content, and web search refuses local and private addresses.

While the AI controls a tab, Chrome shows a "Palinurus started debugging this browser" bar. Extensions cannot hide it; it goes away when you close the side panel or press ⋯ → **Detach** on the Developer tools tab, and by itself 5 minutes after the AI last used the tab.

The exact rules of each item are in [Features · Staying in control](docs/features.md#safety), and what goes where is spelled out in [PRIVACY.md](PRIVACY.md).

## What people use it for

- **QA of your own web app**: write down flows like "sign up → sign in → post → delete" and run them before a release. A 500 response or a JavaScript error fails the case even when the screen looks fine.
- **The AI explores, CI repeats**: once the AI has found the way, export a Playwright spec into your repository and record again only when the screen changes.
- **Repetitive form filling**: connect a folder and ask "fill in this order form from notes/order.txt".
- **Collecting data**: "list the products, prices and links on this page as a table" → save as CSV. Pages that load more as you scroll are loaded to their end in one step (chat histories upward), and long pages are searched instead of read page by page; a vision model can see a whole long page as one overview image and then read the parts it needs.
- **Site checks**: check every link without clicking around, and find accessibility problems (missing alt text, unlabeled fields, low contrast).
- **API debugging**: have a button pressed, see which request went out and copy it as cURL.
- **Reading other languages**: articles paragraph by paragraph, comics and webtoons on the picture itself.

## Documentation

| | |
|---|---|
| [docs/features.md](docs/features.md) | Every feature: when to use it, how to ask, what you get, and the fine print |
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

The statue pictures (banner and bust) are generated images, not photographs of a real sculpture. The feature pictures show the real extension, driven on demo pages with scripted model answers (`tests/e2e/doc-images.spec.ts`).
