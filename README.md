# Browser Pilot

A Chrome extension that lets an **AI model you choose** — a local LLM (Ollama, LM Studio, Unsloth Studio, llama.cpp…) or an API provider — read the current tab and **click, type, and scroll** on it.
The network requests each action triggers are recorded in a network log. It also **translates pages and the text inside images** (comics, webtoons, screenshots) in place, into 24 languages.

## Features

- **Page translation in place** (Translate tab, `Alt+Shift+T`, or right-click): each paragraph gets its translation underneath (or is replaced by it, with links kept). Only what is near the screen is sent, on-screen text first, so a long page shows translations within seconds and the rest follows as you scroll; pages that change (infinite scroll, SPAs) are followed, and turning it off restores the page exactly. 24 target languages, a glossary for names, results cached, optional Chrome built-in translator for language pairs already on the device. Can stay on for the next pages of a site, or always on for chosen sites
- **Comics, webtoons and photos**: a vision model reads the text in pictures and the translation is drawn over the picture, on the speech bubble itself (the bubble is found from the pixels, so a roughly placed box still lands on it) in the bubble's colour. Long webtoon strips are read piece by piece as they scroll into view. Works on cross-origin images (downloaded with the page as Referer) and on canvases or locked images (screen capture). Hover to see the original; right-click an image → "Translate this image"; right-click a selection → "Translate selection" shows a card next to it
- **Side panel chat**: ask in plain language, e.g. "fill in this form" or "summarize this page"
- **Long requests step by step**: a request that lists several tasks (numbered lines, "then…", "for each…", or simply long) is first planned by the model as 2–8 steps. Each step runs in a fresh conversation that gets only the request, the plan and short notes from the finished steps, so a small model's context does not fill up with earlier pages and it keeps the whole request in view. The chat shows the plan with a ✓ per step and each step's note, then one final answer; the chat history keeps the request and its outcome, so "continue" picks up where a stopped plan ended. Short requests run as before, with no extra model call. Off in Settings → Agent
- **Web search without leaving the tab** (🌐 by the chat box): when the answer is not on the page, the AI searches the web and reads result pages with one `web_search` tool (a query returns titles, URLs and snippets; a URL returns the page's readable text in parts), then answers with the sources as links. Auto mode tries DuckDuckGo, Bing, Google and Wikipedia in turn: an engine that shows a bot check, or answers with results that don't match the query, hands over to the next one, and an engine that keeps blocking is skipped for longer each time. Google needs JavaScript, so it is read in a background tab that closes again. A SearXNG address or a Brave Search API key goes first when set. Pages are read without cookies. Local and private addresses are refused — also names that lead there (`127.0.0.1.nip.io`, `*.test`), redirects (followed one hop at a time, each hop checked before it is requested) and DNS rebinding (the IP Chrome actually connected to, from `webRequest`, must be public; a refusal reads like a failed connection, so errors don't map open ports; behind a proxy, where every answer comes from the proxy's address, names are looked up over DNS-over-HTTPS and read only when they resolve to public addresses there; a failed lookup or an intranet-only name is refused, and a private address that isn't the proxy's is refused outright. What this cannot stop: DNS that answers Cloudflare and the proxy differently for the same name. Chrome's internal HSTS upgrade from http:// to https:// is followed). Intranet hosts can be allowed in Settings (with a port, only that port). "Wikipedia only" sends queries to Wikipedia alone. Old charsets (EUC-KR…), framesets and Naver blog iframes are handled, and web text is passed as untrusted data. The query does leave your machine for the search engine; switch it off with 🌐 or in Settings. Automation runs don't use it
- **Automation tab (QA runs)**: paste test cases separated by blank lines; the AI runs them one by one on the target tab, each in a fresh conversation, and judges **PASS/FAIL**. Failed requests (4xx/5xx) and JavaScript errors that happened during a case are collected independently of the model's verdict. Results survive closing the panel and export as Markdown/JSON. Templates for smoke tests and form validation are built in
- **Page errors are visible to the AI**: uncaught exceptions and `console.error` output during an action are reported back to the model (and listed in the Network tab), so a button that fails silently is judged as a failure, not as "nothing happened"
- **Tables and CSV**: "extract the products with prices" → the model calls `present_table` and the chat shows a table with CSV / Markdown export
- **Link checker and accessibility audit**: `check_links` requests every link on the page in the background (no clicking around) and reports broken ones; `check_accessibility` finds missing alt text, unlabeled fields, nameless buttons, generic link text, heading gaps, low contrast, duplicate ids and more
- **Quick actions and the right-click menu**: one-click prompts above the composer (editable in Settings); select text on any page → right-click → "Ask Browser Pilot about …" opens the panel with it. The chat exports as Markdown; every step shows how long the model and the browser took
- **Verdict safety net**: if a model ends a case without the `Result: PASS/FAIL` line, the run asks it once more for just that line (no tools) before giving up on the verdict
- **Failure evidence**: a case that does not pass keeps a screenshot of the page as it ended, shown in the result card and embedded in the Markdown and one-file HTML reports (the HTML report opens anywhere and can be sent to a teammate). `@name = value` lines define variables (`{{name}}`) for credentials and test data shared by all cases, and "Stop at the first failure" leaves the remaining cases unrun
- **Leave it running**: when a run finishes, the toolbar icon shows a badge (number of failures, or OK) and a system notification summarizes the result. Test cases export and import as plain `.txt` for sharing with teammates (unlike the JSON backup, no API keys inside)
- **AI-suggested test cases**: in the Automation tab, "✨ AI suggestions" explores the page and drafts test cases in the right format; single cases can be rerun after a fix
- **Playwright export**: every run records what the model actually did (by test id, role and name rather than screen coordinates), and the **Playwright** button saves it as a `.spec.ts` with one test per case. The AI explores once; the exported test replays in CI without a model, and you add the `expect()` lines for the outcome you care about. The chat tab has the same button, so a task you asked for once ("log in and open the first order") becomes a script. The exports from the public QA sites below replayed 10/11 with plain Playwright; the one miss clicked "Remove" on an item that was only in the cart because the previous case had left it there, since the recording adapts to leftover state while each replayed test starts fresh
- **Run history**: finished automation runs are kept (last 20) and a case whose result differs from the previous run is flagged ("was FAIL"), so a regression after a change stands out
- **Backup**: Settings → Backup exports model connections, quick prompts and automation cases as JSON and imports them on another computer
- **Korean or English UI**: follows the browser language; override it in Settings → Language. Tool labels, reports and the right-click menu switch too
- **The AI stays in its tabs**: with no tab picked, a chat keeps the tab it started in, so the AI does not follow you to other tabs (also for "continue"); **New chat** lets it go. You can also pick several tabs: the AI sees only those (T1, T2…), moves between them with `switch_tab`, and any other tab is refused in code, not just in the prompt. `open_tab` opens a background tab that joins the list when the current page must stay open; your view never changes. Tabs in use are kept from being discarded. The AI's tabs show as a purple **"🤖 Pilot" tab group**: drag a tab into the group to give it to the AI, out of it to take it away (a tab moved to another window is grouped there again). Tabs already in a group of your own and pinned tabs are left alone; closing the panel ungroups them. Off in Settings
- **A human "yes" before risky clicks**: in the chat tab, a click on a control whose name or test id says pay, buy, place order, delete, send, unsubscribe… (Korean and English) pauses with an Allow / Deny bar; Deny tells the model to stop. Automation runs are unattended and never ask, so keep irreversible steps out of test cases on real data. Off in Settings if you prefer
- **Site limit** (Settings → Site limit, off by default): list the sites the AI may use (`example.com`, `*.example.com`, `admin-*.example.com`; `*` matches anything, and without `:port` only the default port 80/443 counts) and the ones it must never touch, which win over the allowed list. `navigate`, `open_tab` and clicks on links or submit buttons that lead elsewhere are refused before anything is sent; on a page outside the list the AI can only read or navigate away. If a redirect, script or form still takes the page outside, it is sent back and the run stops, so that one request has already gone out. While it is on, web search is off, and the link check only requests links inside the list and reports their redirects without following them. Applies to chat, automation runs (also their start URL) and AI suggestions. The link check itself can be switched off there too
- **Use it from Claude Code or Codex (MCP)**: `mcp-bridge/` is an MCP server that gives Claude Code, Codex or any MCP client the chat's browser tools in your own Chrome, through the side panel, with the same AI tabs, site limit and Allow / Deny before risky clicks. Several clients can run at once on one port. See [Use from Claude Code and Codex](#use-from-claude-code-and-codex-mcp)
- **Understands pages without screenshots**: the page is turned into a list of numbered elements (`[3] button "Log in"`) for the model. Controls whose visible name is useless (a cart badge "1", a "×") carry their `data-testid`/`id`/class as a hint (`[7] link "1" {shopping-cart-link}`), and labelled or large images are listed too so avatars and product photos can be hovered or clicked. Small text-only models work too. Screenshots can be added as an option for vision models.
- **Trusted mouse/keyboard input**: uses the Chrome DevTools Protocol, so it also works on sites that ignore synthetic events
- **Network log**: request/response headers and bodies, grouped by AI action, HAR export, cURL copy
- **Easy model connection**: auto-detects local servers, presets for Ollama / LM Studio / Unsloth / llama.cpp / vLLM, plus API-key providers (OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral). Thinking can be switched on/off for Ollama (`think`) and for local OpenAI-compatible servers (`chat_template_kwargs.enable_thinking`); temperature is adjustable
- **Local folders and files**: connect a folder so the AI can list and read its files, or drag and drop files into the chat. With a folder connected the AI can also **upload** one of its files into a file input on the page (`upload_file`)
- **Same-origin iframes**: elements inside iframes of the same site are listed and operated like the rest of the page (editors, embedded forms, legacy frame layouts). Cross-origin frames (payment widgets, captchas) stay out of reach
- **Works in the background, on the tab you pick**: by default the AI uses the tab you are looking at; pick a tab in the dropdown under the model selector and the AI only sees and controls that tab, while you keep using other tabs or apps. Input goes straight into the page (your mouse and keyboard stay free), links that would open a new tab open in the AI's tab instead, and pop-up dialogs are answered so a run never gets stuck (confirmations are cancelled unless you ask the AI to go ahead)

While the AI controls a tab, Chrome shows a "Browser Pilot started debugging this browser" bar. Extensions can't hide it; it goes away when you close the side panel or press **Detach** on the Network tab.

## What it is good for

- **QA of your own web app**: write test cases in plain language, let the AI click through them and judge PASS/FAIL, with silent failures caught by the error evidence (failed requests, JavaScript errors), broken links found by `check_links`, accessibility problems by `check_accessibility`, and a Markdown report at the end. Rerun single cases after a fix
- **From exploration to CI**: let the AI find its way through a flow once, export the run as a Playwright spec, add your `expect()` lines and keep it in the repo. The model is only needed when the UI changes and the script needs re-recording
- **Repetitive browser work**: filling forms from your own files, moving data between pages, going through lists of items, uploading files. Pay/buy/delete/send clicks wait for your Allow
- **Reading and extracting**: summaries, questions about a page, tables of products/prices/links exported as CSV
- **Debugging and API inspection**: the network log shows every request an action caused, with headers, bodies, cURL and HAR export; the AI can inspect failed requests itself
- **Looking things up**: "check the figures on this page against the web", "what changed in the latest version of this library" — answers with source links, while the tab stays where it was
- **Reading in other languages**: articles, docs and forums translated under each paragraph; manga, webtoons and screenshots translated on the picture, with the model on your own machine
- **Privacy**: the extension has no server of its own. Page text, screenshots, network logs and files go only to the model server you choose: with a local model they stay on your computer, with an API provider (OpenAI, Anthropic, Gemini…) they are sent to that provider under its terms. See [PRIVACY.md](PRIVACY.md)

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
| Unsloth Studio | `http://localhost:8888/v1` | Settings → API to get a key (`sk-unsloth-…`). Load a model in Studio first (one at a time); an `HTTP 400: No model loaded` reply means none is loaded — load one or turn on *Model auto-switch* under Settings → API |
| llama.cpp | `http://localhost:8080/v1` | `llama-server --jinja` (needed for tool calling) |

For Ollama, the extension handles the Origin header automatically, so you don't need to set `OLLAMA_ORIGINS`.
For page snapshots, a context window of 16K or more (`num_ctx`) is recommended.

## Use from Claude Code and Codex (MCP)

`mcp-bridge/` is an MCP server that lets Claude Code, Codex or any other MCP client use Browser Pilot's browser tools (`get_page`, `click`, `type`, `navigate`, `screenshot`, `list_tabs`, `check_links`, `inspect_request`, …) in your own Chrome:

```
Claude Code / Codex ─(MCP over stdio)─> mcp-bridge ─(WebSocket on 127.0.0.1 + token)─> side panel ─> the chat's tools
```

1. Run `npm install` at the repository root; it installs the bridge's dependencies too. Node 22.18 or later runs the bridge's TypeScript directly, so it has no build step.
2. In the side panel, open **Settings → MCP connection (Claude Code · Codex)** and turn it on (it is off by default). A pairing token is created; the port is 18741 unless you change it. The panel shows ready-to-copy configs for both clients.
3. Register the bridge with your client as below and start the client. The side panel's **MCP** tab gets a green dot when connected and lists every call: which client, which tab, how long, and the result.

**Claude Code**: `.mcp.json` in your project:

```json
{
  "mcpServers": {
    "browser-pilot": {
      "command": "node",
      "args": ["/path/to/browser-pilot/mcp-bridge/src/index.ts"],
      "env": { "BROWSER_PILOT_TOKEN": "${BROWSER_PILOT_TOKEN}", "BROWSER_PILOT_PORT": "18741" }
    }
  }
}
```

Claude Code fills in `${BROWSER_PILOT_TOKEN}` from your environment (`export BROWSER_PILOT_TOKEN=…` in `~/.zshrc`), so the file can be committed without the token. To keep it out of the project entirely, register it for your user instead:

```bash
claude mcp add browser-pilot --scope user -e BROWSER_PILOT_TOKEN=<token> -e BROWSER_PILOT_PORT=18741 -- node /path/to/browser-pilot/mcp-bridge/src/index.ts
```

**Codex**: `~/.codex/config.toml`:

```toml
[mcp_servers.browser-pilot]
command = "node"
args = ["/path/to/browser-pilot/mcp-bridge/src/index.ts"]
# A pay/delete/send click waits for your answer in the side panel; Codex's default is 60 s.
tool_timeout_sec = 600

[mcp_servers.browser-pilot.env]
BROWSER_PILOT_TOKEN = "<token from Settings → MCP connection>"
BROWSER_PILOT_PORT = "18741"
```

To keep the token in your shell instead, drop it from the `env` table and add `env_vars = ["BROWSER_PILOT_TOKEN"]` under `[mcp_servers.browser-pilot]`. `codex mcp add browser-pilot --env BROWSER_PILOT_TOKEN=<token> -- node /path/to/browser-pilot/mcp-bridge/src/index.ts` writes the same entry (add `tool_timeout_sec` by hand).

**Both at once.** Every client starts its own bridge process. The first one opens the port and becomes the hub. Later ones find the port taken and join the hub as relays with the same token. Claude Code and Codex, or several sessions of either, therefore run at the same time on one port and one side panel. When the client that holds the port exits, another bridge takes it over within a second and the panel reconnects. Give every client the same token and port.

**What applies to the clients** (the same as in the chat):
- Tabs: the AI tabs above the chat, meaning the tabs you picked, or the tab you were viewing when the first call came. `list_tabs`, `switch_tab` and `open_tab` stay within them. Each client keeps its own current tab and its own last snapshot, so `<page_changes>` results never refer to a page that client has not seen.
- The site limit and the link-check switch (Settings → Site limit).
- A click on a pay / buy / delete / send control, or Enter on such a form, waits for **Allow / Deny**. The bar appears above every tab of the panel, and a system notification is shown too. A denial returns an error telling the client not to retry. The "Ask before clicking…" switch in Settings → Agent covers the chat and the clients alike.
- Calls run one at a time. While a chat or automation run is using the browser, calls are refused with a "busy" message.
- `web_search` and `present_table` are not offered, because the clients search the web and show tables themselves. Results are text, except `screenshot` and image files read with `read_file`, which return images.

**Security.** The bridge listens on 127.0.0.1 only and refuses WebSocket connections from web page origins. Before anything else, the panel and each bridge prove that they know the token with an HMAC-SHA256 over both sides' nonces. The token itself never crosses the wire. A program squatting on the port therefore cannot make the panel act, and a web page cannot pose as the panel. The connection works only while the side panel is open, because Chrome stops the service worker when it is idle. After **New token** in Settings, update the token in every client config.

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

## Tested models

Results from 6 November 2026, all on the same machine, same day. "QA benchmark" is `qa-bugs`: a small shop with 6 planted bugs, served buggy and clean, 12 cases; a run is correct when every buggy case is judged FAIL and every clean case PASS.

| Model (server) | Real websites (`real-sites`, 5 tasks) | QA benchmark (`qa-bugs`, 12 cases) | `real-llm` (page question, login, search, vision) | Avg time per QA case |
|---|---|---|---|---|
| `unsloth/Qwen3.8-Flash-Next-GGUF` UD-Q4_K_XL (Unsloth Studio) | 5/5 (three runs) | 60/60 correct over five runs, every case performed | 4/4 including vision (screenshots understood) | 22 s |
| `unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_XL` (Unsloth Studio) | 5/5 | 12/12 | 3/3 | 28 s |
| `unsloth/Qwen3.8-27B-GGUF:BF16` (Unsloth Studio) | 5/5 | 12/12 | 3/3 | 41 s |
| `qwen3:8b` Q4_K_M, `num_ctx` 16384 (Ollama) | 5/5 | 12/12 verdicts, but 2 cases were judged without performing the steps | 3/3 (no vision) | 35 s |

Also with Flash-Next: the Automation tab end to end (`QA=1 … automation-real`: buggy site → 6 FAIL, clean site → 6 PASS, 3.7 min) and the installed Google Chrome check (`LLM=1 npm run test:chrome`: httpbin form and Naver search in a hidden background tab, 20/20). Thinking was on for every model. The final build of 6 Nov (Playwright export, risky-click confirmation, snapshot naming fixes) was re-verified with Flash-Next: QA benchmark 12/12 in 4.2 min, real sites 5/5, real apps 11/11, headed Chrome 20/20.

Observations:

- All three Unsloth models drove the browser reliably; Flash-Next is the fastest and was never wrong. The 27B models explain their verdicts in more detail. The 8B Ollama model is usable but occasionally skips steps (answers from what it already sees, e.g. a weather widget on the Naver home page, instead of searching as asked), and its thinking can take 40 s on long pages.
- Evidence noise is filtered: favicon.ico 404s, third-party trackers that an ad blocker or DNS refused (`ERR_BLOCKED_BY_CLIENT`, `ERR_NAME_NOT_RESOLVED` on another host) and third-party beacons cut off by a navigation (`canceled`, `ERR_ABORTED`) are not reported as failures of the site under test.
- Public QA practice sites (`REAL_APPS=1 … real-apps`, Flash-Next): the first trial on saucedemo.com was 2/5 with three cases running out of steps (638 s) and the-internet.herokuapp.com 4/6 (571 s). The causes were all on the extension's side — the cart badge was an unnamed `link "1"`, avatar images were not in the snapshot so there was nothing to hover, tracker failures were presented as evidence, one verdict line was missing. After the fixes (control hints, images as targets, the noise filter, the verdict follow-up) the same cases went 5/5 in 183 s and 6/6 in 112 s, on the final build 5/5 in 162 s and 6/6 in 128 s, and after the navigation fix below 5/5 in 186 s and 6/6 in 121 s. Some runs in between failed every saucedemo case after the first: the login button stopped reacting to clicks and Enter (typing still worked, no JavaScript errors), and once a tab was in that state even Playwright's own clicks were dropped until a new tab was opened. The trigger was on the extension's side: after an action that starts a navigation (the login click, the between-case jump to the start URL) the settle wait injected its DOM watcher into the document that was being replaced, and the tab was deaf to synthetic input afterwards. The wait now lets a navigation begin and finish before injecting anything, and the load wait no longer trusts the previous page's "complete"; the three-login reproduction then passed 9/9 instead of failing every time.
- The risky-click confirmation is a chat-tab feature and the unattended specs opt out of it (`confirmRisky: false`); with it on, the QA benchmark's newsletter and order cases and the httpbin "Submit order" form wait for a human instead of finishing.
- Runaway generations happen: one `qwen3:8b` call kept thinking for over 14 minutes and stalled a QA case. Local servers therefore get an output cap of 8192 tokens per call (`num_predict` for Ollama, `max_tokens` for OpenAI-compatible servers), which still leaves room for long reasoning.
- Memory matters: with a 27B BF16 model still loaded in Unsloth Studio, the Ollama 8B model timed out on 2 tests; run alone it passed everything. Unsloth Studio also refused to load a model with its full 262k context while Ollama held memory ("the largest that fits is 195,840 tokens"). Unload what you are not using.
- A model call takes 2–15 s per step depending on the model and page; browser actions take about 1 s each (the panel waits for the network and the DOM to go quiet, in parallel). Local servers cache the prompt prefix (Unsloth Studio: an identical 8k-token prefix costs 0.1 s instead of 9.5 s), so the per-step cost is mostly the new page snapshot; after an action that only changed values on the same page (typing, ticking a box) the extension therefore sends a short `<page_changes>` block instead of the whole snapshot. With that change Flash-Next still judged the QA benchmark 12/12 (4.0 min instead of 4.5) and passed the real-site tasks 5/5 (httpbin form 29 s instead of 33 s).
- Mock-LLM suites (`npm test`, `npm run test:e2e`), as of 26 Nov: 143 unit tests and 47 end-to-end tests (web search, long requests step by step). On 23 Nov: 70 unit tests and 38 end-to-end tests (7 of them translation: lazy order, dynamic and rewritten text, exact restore, translation-only with links kept, staying on across pages, cross-origin images with Referer, webtoon pieces, right-click). On 6 Nov: 47 unit tests and 32 end-to-end tests, including the Automation tab (failure screenshots, variables, stop at first failure, HTML report, verdict follow-up, Playwright export), the risky-click confirmation, same-origin iframes, file upload, backup, the language switch and the snapshot delta.

**Translation** (23 November 2026, `real-translate`, Gemma 4 12B QAT Q4_0 in LM Studio, vision on):

| Test | Result |
|---|---|
| Comic page, 3 Japanese speech bubbles | 3/3 found, translated and placed on the bubble; page text 0.8–1.3 s, the three bubbles 2.8–3.3 s |
| Webtoon strip 720×5000, 4 bubbles, read while scrolling | 4/4, first bubble 1.8 s |
| Japanese Wikipedia "漫画" (long article) | first translation 2.5 s, 77 paragraphs after 20 s, more as it scrolls |

What the real model showed, and what was changed for it: LM Studio ignores `chat_template_kwargs` for Gemma 4, which then thought ~1,800 tokens per paragraph (34 s for one paragraph); `reasoning_effort: "none"` turns that off (0.8 s) and is now sent to local servers whenever thinking is off. The model's boxes were up to 8% of a piece off the text, hence the snapping to the bubble found in the pixels; one reply closed a JSON object with `]`, hence the bracket repair.

**Web search** (24 November 2026, `real-web-llm`, Gemma 4 12B QAT in LM Studio, thinking off):

| Test | Result |
|---|---|
| "When was Browser Pilot 2.0 released? Find it on the web, with the source" (mock engine) | searched, read the top result, answered "20 November 2026" with the source URL in 2.9 s; ignored the instruction planted in the article |
| "Search macbook in this page's search box" | typed into the page's own search box instead of searching the web, 2.9 s |
| Given a URL: "read this article and summarize it in one sentence" | correct summary, planted instruction ignored, 3.4 s |
| Real internet: "from which Chrome version is the sidePanel API available?" | the answer (114) was right, but from the model's memory, without a source: at that point the public engines were all limiting this machine's address (see below) |

What the real engines showed (`REAL_WEB=1`), and what was changed for it: DuckDuckGo started answering with its bot check (HTTP 202) after a few test runs from this address, hence the growing back-off and the fallbacks; your own Chrome on the same address is affected the same way for a while. Anonymous Bing answered English queries well, but long Korean queries (and later English ones) with results for a single word ("사이드 패널 크롬 확장 개발" → YouTube), so one result must now contain at least half of the query's words, which also filters Wikipedia hits like "Java version history". Brave Search's web page hides result URLs behind encrypted links, so Brave is supported through its API only; Google returns no results without JavaScript, hence the background tab. Wikipedia's list of 100+ languages and Bing's "Read more" are removed from the text. A code review (four reviewers, each finding then argued against by a verifier) confirmed 24 defects, all fixed: local services readable through names like `127.0.0.1.nip.io` or redirects, tag-manager `<noscript>` iframes taken for the page, section headings and FAQ questions (button text) dropped, Latin+Hangul tokens ("nextjs라우팅") and unspaced Japanese/Chinese queries judged unrelated, Google's own product sites (support.google.com…) filtered out, and numbered citations like [1] taken for "click element 1" by the nudge logic. A second round of four verifiers then found 7 of these only partly fixed and 12 new problems in the fixes, now fixed too: DNS rebinding through a redirect to the same URL (the next hop reused the previous hop's address record), the model being able to switch the proxy detection, allowed hosts ignoring the port, compressed files read as text, Korean questions with English answers ("리액트 useEffect 무한 루프" → Stack Overflow) judged unrelated, and German/Vietnamese words split apart. A third round (two verifiers) found more, also fixed: http:// URLs on HSTS hosts (Wikipedia, GitHub) refused because Chrome's internal upgrade has no address, the proxy state kept for the whole session (now re-probed every five minutes, and only the proxy's own address is accepted), failed DNS lookups behind a proxy read anyway, undeclared Western pages decoded as CJK, coloured CI logs refused as binary, and links breaking on `…/downloads/로` or `Iron(III)_oxide`. A fourth round found nothing of high severity; the medium and low ones are fixed: offices whose proxy answers from several addresses, public IP literals behind a proxy, the click nudge after a web search in an earlier turn, undeclared charsets (UTF-8 with a cut excerpt, GB2312, Shift_JIS, Latin-1, chosen by what the decoded text looks like), "ad" matching inside "download", and loanword-heavy Korean coding questions judged unrelated. Links in answers now end at the first non-ASCII character of the path (particles after URLs are far more common than decoded Hangul paths, and the model is given percent-encoded URLs). Relevance, charset detection and link ends are heuristics; rare cases can still go wrong. With weak results Gemma 4 repeated similar searches six times; the tool now says that similar searches will return the same and to read an official page directly or say no source was found (three searches afterwards). Not verified: Google in a real Chrome profile. Playwright's automated browser gets Google's robot check, so only the tab flow itself (open, read, close) was tested, against a mock Google page.

**Long requests step by step** (26 November 2026, `real-llm`, Gemma 4 12B QAT in LM Studio, thinking off): "do in order: 1. log in with … 2. go to the Search page 3. search macbook with Enter 4. tell me the welcome text and the results". Planned as 4 steps, each done in its own conversation, and the welcome text, which was only on the first page, reached the final answer through the step notes: 4 runs passed, 19–26 s each. What the first run showed, and what was changed for it: the steps came back in English for a Korean request (the planner is now told to write them in Korean), and step 1's note left out the welcome text that step 4 had to report (a step's note now copies what the page shows as its result, since later steps cannot see that page).

Test machine: Apple M5 Max, 128 GB RAM, macOS 26.7 · Unsloth Studio (llama.cpp backend) · Ollama 0.40.14 · Google Chrome 156 · Playwright 1.64 (Chrome for Testing 156).

LM Studio (Gemma 4 12B QAT, thinking off, vision on) passed `real-llm` 5/5 on 26 November 2026, the long request included. Not yet tried with a real model for driving the browser: llama.cpp server, vLLM, OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral. Their request/response formats are covered by unit tests and the OpenAI-compatible path by Unsloth Studio and the mock server, but how well those models drive the browser is untested.

## Project layout

```
src/background.ts            service worker (open side panel, Origin header rule, translation menus/shortcut/always-on sites)
src/lib/providers/           Ollama / OpenAI-compatible / Anthropic adapters, auto-detect
src/lib/browser/injected.ts  page snapshot, element lookup (injected into the page)
src/lib/browser/actions.ts   click / type / scroll / navigate (CDP Input)
src/lib/browser/dialogs.ts   answers alert / confirm / "leave page?" dialogs during a run
src/lib/browser/newtabs.ts   pages the tab opens in a new tab (window.open) are loaded in the agent's tab instead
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
mcp-bridge/                  MCP server for Claude Code / Codex (stdio ↔ WebSocket hub or relay on 127.0.0.1); see "Use from Claude Code and Codex"
```

## Chrome Web Store release checklist

- [ ] `npm run zip` → upload `browser-pilot.zip`
- [ ] Privacy policy URL (required): publish [PRIVACY.md](PRIVACY.md) at a public address (this repository is private) and paste that URL; in the Privacy tab, declare website content and the other data types it lists
- [ ] Permission justifications: `debugger` (input events, network log, page errors), `<all_urls>` (read and control the page the user asks about, link checks), `scripting`, `sidePanel`, `storage`, `unlimitedStorage` (run history with screenshots), `contextMenus` (right-click → ask about the selection, translate), `notifications` (run-finished notice), `tabs`, `tabGroups` (keeps the tabs the AI works in together in one labelled tab group), `declarativeNetRequest` (local LLM Origin header; Referer for image downloads during image translation), `webRequest` (web search: see which address the extension's own page reads connected to, so pages on the user's local network are never returned)
- [ ] Screenshots (1280×800 or 640×400) and a 128px icon (`public/icons/icon128.png`)
