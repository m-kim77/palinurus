# Features in detail

[← README](../README.md)

Each feature is described in the same order: **when to use it → how to ask → what you get**. The fine print is under **Details** in each section.

| I want to… | Go to |
|---|---|
| install it and try it once | [The first five minutes](#start) |
| have a page operated for me | [Chat](#chat) |
| keep the AI from pressing things it should not | [Staying in control](#safety) |
| look up what is not on the page | [Web search](#web) |
| test my own site | [Site tests](#site-tests) |
| have the same job done for a whole list | [Autopilot](#autopilot) |
| read a page or a comic in another language | [Translation](#translate) |
| find out whether my model is good enough | [Aptitude test](#aptitude) |
| look at requests and responses | [Developer tools](#devtools) |
| let it read or upload my files | [Models, files and the rest](#files) |

<a id="start"></a>

## The first five minutes

1. **Install**: load the extension as the [README](../README.md#1-install) describes.
2. **Open the panel**: click the Palinurus toolbar icon (or press `Alt+Shift+P`). The side panel opens on the right with three tabs: **Chat · Automation · Settings** (the Dev tools tab appears once you switch it on).
3. **Connect a model**: Settings → Model connections → **Find models on this computer**. For a cloud model, pick the provider on the same screen and enter your API key.
4. **First request**: open any page and send `Summarize this page in 3 lines` in the chat.
5. **Have it operate the page**: write what should be done, e.g. `Type "macbook" into the search box and search`. Each action the AI takes is shown as a line.

While the AI controls a tab, Chrome shows a "Palinurus started debugging this browser" bar. Extensions can't hide it; it goes away when you close the side panel, or 5 minutes after the AI last used the tab.

<a id="chat"></a>

## Chat

**When**: you want a page summarized, a form filled in, or a job done that takes several clicks.

**How to ask**

```text
Summarize this page
Type "macbook" into the search box and search
Fill in this form from my file
```

**What you get**: every type and click the AI makes is shown as a line, with the time the model and the browser took, followed by the answer.

![Chat: the AI enters the email and the password and presses Sign in](images/features/en/chat.png)

### Tables and CSV

"Extract the products with prices" → the model calls `present_table` and the chat shows a table with CSV / Markdown export.

![A product list turned into a table](images/features/en/table.png)

### Long pages and images

- **Load a long page in one call**: `load_all` scrolls a page that loads more as you scroll (infinite feeds, lazy lists, also a list inside its own scrolling box) to its end: it scrolls, waits until the network is quiet, and repeats until the page stops growing or a limit is hit (20 rounds and 30 s by default; the time limit is strict, the call ends within about a second of it). It starts where the page is scrolled, so your view does not jump; when that skipped rows a virtualized list never showed, the summary says so and `from_top: true` starts from the top instead. `direction: "up"` loads a page that grows upward, like a chat history that loads older messages at the top, and ends at the top. A list that drops old rows as it loads new ones keeps everything it showed. It only scrolls; it never presses "Load more". The model gets a short summary (rounds, why it stopped, height and text before and after, requests caused, the first text added), not the whole text.
- **Nothing lost in virtualized lists**: lists that remove rows once they scroll away are read along the way. Until the page navigates, `get_page_text` and `search_text` read that collected text when it is longer than what the page holds now, and say so. That text, and `list_images`' ids, are kept separately for the side-panel chat and for each connected MCP client, and dropped when the client disconnects.
- **Search instead of paging**: `search_text` greps the page text (plain or regular expression, case-insensitive) and returns each match with its character offset and the lines around it, so the model reads only that part with `get_page_text`. A pattern that would run away is stopped after a few seconds. `find` is still the tool for elements to click or type into.
- **Images as text, then as one picture**: `list_images` lists the page's images (img, picture, video posters, CSS backgrounds) one line each with an id, sizes, alt text, address, link and whether it is in view. With a vision model, `view_images` puts up to 16 of them on one numbered contact sheet. Images come from what the tab already loaded; one the page has not loaded yet is fetched without cookies and only inside the site limit, never from a private-network host of another page (a public name that answered from a private address is refused, and its site is not asked again in that session; an answer Chrome reports no address for is not used), and a refused or failed one shows as a grey cell with the reason in the text.
- **A whole long page in screenshots**: with a vision model, `screenshot` with `overview: true` returns one image of the whole page scaled down to at most 1568 px, with a numbered band for each screen-height part (band numbers are `part` numbers). A page longer than about 6 screens gets its bands laid out side by side in columns, each at least about 250 px wide; if even that cannot hold every band, the result says so and `overview_page: 2` returns the next image; `part: n` (or `parts`, up to 3 per call) returns those parts at readable scale. The parts are captured without moving your view when the browser allows it; otherwise the page is scrolled to each part and put back, with headers stuck to the top shown only once. At most 30 screens are captured, and filled-in secret values are hidden in every piece as in a plain screenshot.
- **Frames of other sites**: `get_page_text`, `search_text` and what `load_all` collects include the text of frames from other sites (up to 3 deep, 20 frames, 10,000 characters each), each under a `[frame: origin]` line in document order; hidden and zero-size frames are skipped. A frame on a site outside the site limit is named but not read. Elements inside such frames are not listed or clickable.
- **HTML of chosen elements**: `get_html` returns the HTML of up to 30 refs at once, or of their ancestors (`up`, e.g. the `<form>` around a field), with children to a chosen depth. It shortens by structure, never mid-tag: every tag and attribute name stays, long texts and attribute values keep their start with a count of what was left out, runs of look-alike siblings show three, deeper levels become a comment with their count and size, and inline scripts keep their first 500 characters. The total per call depends on the page detail (4,000 / 12,000 / 40,000 characters) and is shared among the elements. Values of hidden and password inputs and of token-, csrf-, session- or key-like attributes are hidden unless the site is listed in Settings → Developer → "Sites whose requests the AI sees unmasked". Read-only: it sends no request.
- **Text that flashes by**: while an action runs, text that appears and goes again before the page is read (a toast, a status line, an alert in a live region) is listed in the action's result with how long it was visible, at most 5 entries.
- **Ask a reader model instead of reading it all** (`ask_page`, offered when a model connection exists): the page text (or chosen refs, or a stretch given by offset and length) is copied by code, secrets masked, cut into parts that fit the reader model's context (at most 8, read one after another), and sent to that model in separate calls with no tools. It must reply in a fixed JSON shape (found, answer, quotes, read fully). Each quote is checked against the text, ignoring whitespace: quotes that are not there are dropped and counted, kept ones get their character offset. The result is framed as data, says how much text was read, and a not-found answer is one line. Settings → Model → **Reader model (ask_page)**: "Same as the chat" (the default) or another saved connection, for example a small local model. Its calls are recorded in Usage under their own reason and do not count toward the completion rate. If the model is not loaded, its server is off, or its context is too small, the result says so and what to do.
- Saved secrets are hidden in everything these tools return, as in the page text.

### Several actions in one call

- **`run_steps`** runs 1–10 actions on the current page in one call: click, type, select_option, press_key, hover, scroll and wait. No navigation, no JavaScript and no vault fills. The list is checked first; an invalid list runs nothing. Each step goes through exactly what a single call goes through: the site limit, the risky-click check and its question (which names the step, e.g. "step 2 of 3 of run_steps"), permission levels and auto-allow, secret masking, step recording, and the requests and JS errors it caused. The run stops after the first step that fails, is declined, moves to another document or opens a dialog; the rest are reported as not run. The result is one line per step, then one page result (the changes, or the whole page after a navigation), with requests, errors and toasts tagged by step number.
- **`fill_form`** fills 1–30 fields (`ref` and `value`: text, an option's text or value, or true/false for a checkbox or radio; a vault key with `saved`). It never submits, tries every field, and reports one line per field plus one page result. Saved steps and secrets are the same as for separate `type` / `select_option` / `click` calls.
- Automation recordings, autopilot and replay treat a run as its separate steps.

### Page detail

Settings → Chat and tasks → **Page detail** sets how much a page snapshot shows, for the chat, automation and MCP clients alike:

| Level | Elements (off-screen) | Visible text | Extras | `get_html` budget |
|---|---|---|---|---|
| Compact | 80 (20) | 1,000 chars | — | 4,000 chars |
| Standard (default) | 150 (40) | 2,500 chars | — | 12,000 chars |
| Full | 400 (150) | 8,000 chars | heading outline, tables (size and headers), forms (action, method, hidden inputs), id/name/data-* on each element | 40,000 chars |

The model can ask for another level for one `get_page` call (`detail`); action results keep the setting. Hidden input values at Full follow the same rule as `get_html`.

### Handy to know

- **Quick actions**: one-click prompts above the chat box (editable in Settings → Chat and tasks).
- **Right-click**: select text on any page → right-click → "Ask Palinurus about …" opens the panel with it.
- **Export**: ⋯ above the chat saves the chat as Markdown.
- **Playwright**: ⋯ → **Actions as Playwright** saves the clicks and typing of this chat as a `.spec.ts` that replays without a model.
- **Link checker and accessibility audit**: `check_links` requests every link on the page in the background (no clicking around) and reports broken ones (private-network addresses of another host, and redirects into them, are left unrequested); `check_accessibility` finds missing alt text, unlabeled fields, nameless buttons, generic link text, heading gaps, low contrast, duplicate ids and more.

### The tabs the AI uses

The AI stays in **the tab the chat started in**. It does not follow you to other tabs, so you can do something else meanwhile.

<!-- Picture to add: the AI's tab group in the tab strip, and the border on the tab in use -->

<details>
<summary>Details: picked tabs, the tab group, keeping the chat</summary>

- **Works in the background, on the tab you pick**: by default the AI uses the tab you are looking at; pick a tab in the dropdown under the model selector and the AI only sees and controls that tab, while you keep using other tabs or apps. Input goes straight into the page (your mouse and keyboard stay free), tabs and windows a page opens open in the background and join the AI's tabs (it is told and can `switch_tab` to them; an automation run loads them in its own tab instead), and pop-up dialogs are answered so a run never gets stuck (confirmations are cancelled unless you ask the AI to go ahead).
- **The AI stays in its tabs**: with no tab picked, a chat keeps the tab it started in, so the AI does not follow you to other tabs (also for "continue"); **New chat** lets it go. You can also pick several tabs: the AI sees only those (T1, T2…), moves between them with `switch_tab`, and any other tab is refused in code, not just in the prompt. `open_tab` opens a background tab that joins the list when the current page must stay open; your view never changes. Tabs in use are kept from being discarded.
- **The AI's tab group**: the AI's tabs show as a tab group titled with the model, or the MCP client, and what it is doing ("Sonnet 5.5 · clicking"), in its maker's colour (Anthropic, OpenAI and Google; every other model, and models on your own machine, in teal): drag a tab into the group to give it to the AI, out of it to take it away (a tab moved to another window is grouped there again). Tabs already in a group of your own and pinned tabs are left alone; closing the panel ungroups them. Off in Settings → Chat and tasks.
- **Seeing the AI at work** (chat and MCP): the tab in use gets a softly pulsing border and a chip saying who is doing what; moving to another tab is announced briefly. The AI's cursor glides to what it clicks, and scrolling goes in small steps. The side panel lists the work now under way ("Working now") with Go to tab and, for the chat, Stop. None of it shows in the AI's screenshots, snapshots or page text. Each part, and the motion speed, in Settings → Chat and tasks → Showing the AI at work.
- **The chat survives closing the panel**: each window's chat (what you saw, the conversation the model gets, and its tabs) is kept while the browser runs, so closing and reopening the side panel brings it back and "continue" goes on from it. A request the panel was closed on shows as stopped; send "continue" to pick it up. It is kept in Chrome's session storage, which lives in memory: nothing from the chat is written to disk, and it is gone when the window or the browser closes. **New chat** clears it.

</details>

### Long requests, step by step

A request that lists several tasks (numbered lines, "then…", "for each…", or simply long) is first planned by the model as 2–8 steps. The chat shows the plan with a ✓ per step and each step's note, then one final answer.

<details>
<summary>Details: how the steps run, and when a run stops</summary>

- Each step runs in a fresh conversation that gets only the request, the plan and short notes from the finished steps, so a small model's context does not fill up with earlier pages and it keeps the whole request in view.
- The chat history keeps the request and its outcome, so "continue" picks up where a stopped plan ended.
- Short requests run as before, with no extra model call. Off in Settings → Chat and tasks.
- **Runs until done, stops when stuck**: there is no step limit unless you set one (Settings → Chat and tasks → Advanced → Max steps; leave it empty for none). Instead, a run that keeps doing the same action with the same result (or goes back and forth between two) gets one warning to try something else, and stops if it repeats again.

</details>

<details>
<summary>Details: how the AI sees and operates a page</summary>

- **Understands pages without screenshots**: the page is turned into a list of numbered elements (`[3] button "Log in"`) for the model. Controls whose visible name is useless (a cart badge "1", a "×") carry their `data-testid`/`id`/class as a hint (`[7] link "1" {shopping-cart-link}`), and labelled or large images are listed too so avatars and product photos can be hovered or clicked. Small text-only models work too. Screenshots can be added as an option for vision models.
- **Trusted mouse/keyboard input**: uses the Chrome DevTools Protocol, so it also works on sites that ignore synthetic events.
- **Same-origin iframes**: elements inside iframes of the same site are listed and operated like the rest of the page (editors, embedded forms, legacy frame layouts). Cross-origin frames (payment widgets, captchas) stay out of reach.

</details>

<a id="safety"></a>

## Staying in control

### A human "yes" before risky clicks

In the chat, a click on a control whose name or test id says pay, buy, place order, delete, send, unsubscribe… (Korean and English) pauses with a **Deny / Allow once** bar right above the chat box. Deny tells the model to stop.

![The AI reaches for Place order and the panel asks Deny or Allow once](images/features/en/confirm.png)

<details>
<summary>Details: what is asked about, and the exceptions</summary>

- The buttons do not react for the first 0.4 s and Enter never allows, so a key pressed while typing cannot approve by accident.
- Wider grants (this session, this site) sit on a second line. A pay or buy button is asked about every time, also where a wider grant was given, and its question offers none (at every permission level).
- **Automation runs are unattended and never ask**, so keep irreversible steps out of test cases on real data.
- How much is asked is set by the **permission level** below.

</details>

### CAPTCHAs and bot checks

After an action or a page load, Palinurus looks for reCAPTCHA, hCaptcha and Turnstile (their frames, or a container with `data-sitekey`), a Cloudflare "checking your browser" page, and a plain image with a captcha-named text field. The AI is told that only you can solve it and that it must not try. The side panel shows a notice with the tab's name and a **Go to tab** button (the tab is not brought forward by itself) and waits: in the chat until it is gone or you press **Skip**, for MCP clients as long as an approval waits (10 minutes). Then the AI gets the fresh page, or is told the check is still there and that it must tell you. For the plain kind only, the notice shows the clipped image and a field; what you type goes into the page's field. The image and your answer never reach the model, the chat history, usage or logs. A widget challenge counts as solved when that widget's own hidden response field (`g-recaptcha-response`, `h-captcha-response` or `cf-turnstile-response`) holds a non-empty token; the checkbox frame often stays visible with a tick after success and is not mistaken for an open challenge. Palinurus never solves a CAPTCHA itself and never reads or sends the token; it only checks that the token is there, and then the notice closes and the work continues. Unattended runs (automation) do not wait; the item reports the check.

### Permission levels (how much the AI does on its own)

**When**: pressing Allow every time is too much. One level applies to every site; there is no list of sites to keep. The default is **Ask every time**.

**How to change it** (Settings → Safety and control → **Permissions**): pick a level in the list and it applies at once. Under it, the chosen level shows what it does unasked and what it asks about first. **Ask only for payments and accounts** takes a second press.

| Level | Done without asking | Asked about first |
| --- | --- | --- |
| **Ask every time** (default) | nothing | approve, send, delete and pay buttons; file uploads |
| **Ask only for what is hard to undo** | approve and apply buttons; file uploads | send, delete, pay |
| **Ask only for payments and accounts** | send, delete and approve buttons; file uploads | pay / buy |

<details>
<summary>Details: what is asked at every level, the record</summary>

- **How a control is judged**: by its name together with its test id and its form's id and address. Anything that also says pay, order, card, money, transfer or subscribe is asked about as paying; account, cancel or verify as an account action.
- **Asked about at every level**: paying and buying, account and identity buttons, a form that holds a password or payment field, a page with a payment provider's card frame, `evaluate_js`, saved logins and identity fills.
- **The record**: each press let through is written to the record first (time, tab, address without query values, button name, kind, level, who pressed); what cannot be recorded is not let through.
- **Falling back**: when the same button is let through more than 10 times within a minute (or more than 30 presses of any buttons), counted across all open panels, the level goes back to **Ask every time** and a bar across the panel says why.
- **What the agent is told**: the tool result says "Auto-allowed without asking the user (rule: …)", or that the action waited for the user's confirmation and why the level did not cover it.
- Only the person at the panel can change the level; no model or MCP tool does. Autopilot and site tests do not use it.
- **Logging in with a saved login**: a login saved in Settings → Secret vault (name, id, password, site) is what the AI logs in with when asked to; it fills the id and the password fields with `fill_saved` and presses the button. The model sees entry names only, the password goes from the vault into a password field of the saved site (https, or localhost) and nowhere else, and `key` may be left out, in which case what is saved for that site is used. If the vault is locked, a vault-password box appears above the chat (in the side panel for an MCP client too) and the login goes on once it is open; closing it fills nothing. Runs nobody watches (site tests, autopilot) are not asked and need the vault open beforehand. With nothing saved for the site, or at an SMS code or CAPTCHA, the AI hands over to you.
- **Hide from the AI**: Settings → Secret vault → *Hide from the AI* lists values you never want a model to see: a password, phone number, email, address or any text, each with an optional replacement word. Before any text goes to the model (page snapshots, page text, request bodies, tool results, your own chat message, reader and translation calls) every occurrence is replaced by `[word]`, or by `***` when you gave no word. Phone numbers match their usual formats (`010-1234-5678`, `01012345678`, `+82 10…`). It works whether or not the value was ever filled and with the vault locked. Screenshots hide the value where the page text can be found. If the list cannot be read, nothing is sent to the model. The AI cannot type a `[word]` placeholder into a page (it is told to ask you or use a saved login). The list is stored only on this device and is not in settings backups.

</details>

### Site limit

**When**: the AI should never leave a set of sites. Off by default.

In Settings → Safety and control → **Site limit**, list the sites the AI may use and the ones it must never touch, which win over the allowed list.

```text
example.com
*.example.com
admin-*.example.com
host:8443
```

<details>
<summary>Details: how entries match, and what the limit covers</summary>

- `*` matches anything, and without `:port` only the default port 80/443 counts.
- `navigate`, `open_tab` and clicks on links or submit buttons that lead elsewhere are refused before anything is sent; on a page outside the list the AI can only read or navigate away.
- If a redirect, script or form still takes the page outside, it is sent back and the run stops, so that one request has already gone out.
- While it is on, web search is off, and the link check only requests links inside the list and reports their redirects without following them.
- Applies to chat, automation runs (also their start URL) and AI suggestions. The link check itself can be switched off there too.

</details>

<a id="web"></a>

## Web search

**When**: the answer is not on the page (news, documentation, prices, comparisons, fact checks).

**How to ask**

```text
From which version does Chrome's sidePanel API work? Search the web and name the source
```

**What you get**: the AI searches the web and reads result pages **without leaving the tab**, then answers with the sources as links.

![The AI searched, read the result page and answered with the source](images/features/en/web.png)

**Good to know**

- The query does leave your machine for the search engine, also with a local model. Switch it off with the **Web search** button in the chat box or in Settings.
- Automation runs don't use it.

<details>
<summary>Details: search engines</summary>

- One `web_search` tool: a query returns titles, URLs and snippets; a URL returns the page's readable text in parts.
- Supported engines are a SearXNG server, the Brave Search API, and Google in a background tab.
- Auto mode tries a configured SearXNG address or Brave Search API key first, then Google in a background tab that closes again.
- An engine that shows a bot check (CAPTCHA) is never bypassed and is skipped for longer each time (2–30 min).
- Because Google runs in your own signed-in Chrome, queries can appear in your Google search history; background tab search can be switched off in Settings.

</details>

<details>
<summary>Details: how pages are read, and the safeguards</summary>

- Pages are read without cookies.
- Local and private addresses are refused — also names that lead there (`127.0.0.1.nip.io`, `*.test`), redirects (followed one hop at a time, each hop checked before it is requested) and DNS rebinding (the IP Chrome actually connected to, from `webRequest`, must be public; a refusal reads like a failed connection, so errors don't map open ports).
- Behind a proxy, where every answer comes from the proxy's address, names are looked up over DNS-over-HTTPS and read only when they resolve to public addresses there; a failed lookup or an intranet-only name is refused, and a private address that isn't the proxy's is refused outright. What this cannot stop: DNS that answers Cloudflare and the proxy differently for the same name.
- Chrome's internal HSTS upgrade from http:// to https:// is followed.
- Intranet hosts can be allowed in Settings (with a port, only that port).
- Old charsets (EUC-KR…), framesets and Naver blog iframes are handled, and web text is passed as untrusted data.

</details>

<a id="site-tests"></a>

## Site tests (Automation tab)

**When**: you want to know, before a release, that the flows of your own site (sign in, post, the steps before paying) still work.

**How to ask**

1. Open the page to test in a tab.
2. In the Automation tab choose **Site tests** (shown first; the tab's other mode is Autopilot).
3. On the **Cases** screen, paste test cases separated by blank lines.

   ```text
   Enter test@example.com / 1234 in the sign-in form and press Sign in.
   Expected: a welcome message is shown.

   Enter WELCOME10 as the coupon code and press Apply.
   Expected: a message confirms it and the total drops by 10%.
   ```

4. Press the run button, which stays at the bottom.

Templates for smoke tests and form validation are built in, and **AI suggestions** explores the page and drafts test cases in the right format.

**What you get**: the **Results** screen shows one line per case, with the step being done under the running case. The AI runs the cases one by one on the target tab, each in a fresh conversation, and judges **PASS/FAIL**. Failed requests (4xx/5xx) and JavaScript errors that happened during a case are collected independently of the model's verdict.

![Three cases: two passed, one failed, with its reason and the failed request](images/features/en/qa.png)

> Keep irreversible steps (pay, delete, send) out of test cases on real data: a site test does not ask before it presses.

<details>
<summary>Details: verdicts and evidence</summary>

- **Page errors are visible to the AI**: uncaught exceptions and `console.error` output during an action are reported back to the model (and listed in the Console of the Developer tools tab), so a button that fails silently is judged as a failure, not as "nothing happened".
- **Verdict safety net**: if a model ends a case without the `Result: PASS/FAIL` line, the run asks it once more for just that line (no tools) before giving up on the verdict.
- **Failure evidence**: a case that does not pass keeps a screenshot of the page as it ended, shown in the result card and embedded in the Markdown and one-file HTML reports (the HTML report opens anywhere and can be sent to a teammate).
- **Variables**: `@name = value` lines define variables (`{{name}}`) for credentials and test data shared by all cases, and "Stop at the first failure" leaves the remaining cases unrun.
- **Saved requests**: a case that does not pass keeps the requests it sent and its console messages; **View N requests** on its result row reopens them in the Developer tools view. Settings → General and data → Storage picks off / only cases that did not pass (default) / every case, and lists chats, automation runs, screenshots and saved requests with their sizes, to delete, copy or export the ones you pick.

</details>

<details>
<summary>Details: running again, history, sharing</summary>

- **Leave it running**: when a run finishes, the toolbar icon shows a badge (number of failures, or OK) and a system notification summarizes the result.
- **Rerun**: single cases can be rerun after a fix.
- **Run history**: finished automation runs are kept (last 20) and a case whose result differs from the previous run is flagged ("was FAIL"), so a regression after a change stands out.
- **Reports**: results survive closing the panel and export as Markdown/JSON, and as one-file HTML.
- **Sharing cases**: test cases export and import as plain `.txt` for sharing with teammates (unlike the JSON backup, no API keys inside).

</details>

<details>
<summary>Details: Playwright export, per-case options, explicit checks</summary>

- **Playwright export**: **Playwright** (under ⋯ in the chat, in the results of the Automation tab) saves recorded browser actions as a `.spec.ts` with one test per case. Actions use test IDs, roles and names. Explicit checks become `expect()` calls, so CI can replay and verify the flow without a model. Add any checks described only in natural language to the script.
- **Per-case options**: in the list view of the cases, a case opens its own options (skip in a full run, start address, reset). They are saved in the case text as `@option skip`, `@option start: https://…`, `@option reset: clear` lines (Korean: `@옵션 …`), so the `.txt` export carries them, and they override the suite's values.
- **Per-case setup and checks**: the **Explicit checks** template shows `Setup URL: http://localhost:3000/profile` to override the suite start page while keeping the current login session, and `Setup: Clear the name field.` to give the AI a step to perform first. Add `Check text: Saved`, `Check URL: /profile`, or `Check value: ["#display-name", "Pilot"]` to check rendered text, an exact URL or path (including query and fragment), or the value of one field selected by CSS. Each check has up to five seconds to pass after the AI finishes. A failed check fails the case.

</details>

<a id="autopilot"></a>

## Autopilot (Automation tab)

**When**: "do this for every item in the list", all the way to the end. For example: read the price and the stock from 200 product addresses.

Autopilot is refused unless the connected model's [aptitude test](#aptitude) says "Fit for autopilot"; this is checked again when a run starts, against the model the server really loaded.

**How to ask** (Automation tab → **Autopilot**)

1. **Write the plan.**
   - a goal for one item
   - a list of items, one per line: a link or a description
   - the result columns to fill (`price, stock, note?`; a trailing `?` makes a column optional)
   - a completion criterion
2. Press **Draft a plan**. The model is asked once for how it will work, a criterion if you left it empty, and what may block the job.
3. Press **Start**. Nothing runs until then, and Start is disabled without a criterion.

Instead of typing the list, **Load a CSV** turns each row into a line, and **Have the AI list items from this page** reads the page without clicking anything and keeps only links of that page's own site.

**What you get**: a table with one row per item: its status, the column values and a reason.

![Five product addresses worked through; the product that is no longer sold is skipped with its reason](images/features/en/autopilot.png)

<details>
<summary>Details: code runs the loop, not the model</summary>

- Each item is a fresh conversation that sees the goal, the criterion, that one item and up to five short notes from earlier items, never the rest of the list.
- The model closes an item with `finish_item` (done / failed / skipped, the column values, a reason, what to try next). The table row is then written by code: "done" with a required column empty, or while a request to the run's own sites failed or got a 5xx response, or the page threw an uncaught error, is recorded as failed. A skip needs a reason.
- A model that ends without the call is reminded once, and only an item that ended done passes a note on.

</details>

<details>
<summary>Details: limits, the site list, risky buttons</summary>

- **Limits**: tries per item (2), steps per item, failures in a row before the whole run pauses with the common reason (5), and an optional total time; one try may take 10 minutes at most, and three times the failure limit of skips in a row also pauses the run. A failed item is tried again with the reason of the last try. If the tab is closed, or the table cannot be saved, the run pauses with that reason instead of failing item after item. The plan shows the largest number of model calls the run can make.
- **Always inside a site list**: a run may only touch the allowed sites of the site limit, or, when that is off, the site of the tab and the sites named in the items; the list is shown before Start, a site beyond the tab's has to be ticked by hand, and going on later uses the list confirmed at the start.
- **Always through the confirm gate**: a click on a pay / delete / send control is refused and the item becomes **Needs a look**, unless you wrote that button's exact whole name at the start or chose "Stop and ask in this panel". An address that reads like such an action (`/account/delete`, `?action=remove`, `/logout`) is treated the same way, whether typed by the model or behind a plain-looking link. The chat's "always allow on this site" choices do not apply; uploads, saved logins and identity profiles are never used.

</details>

<details>
<summary>Details: stop, close, continue, export</summary>

- The table is saved after every item. Stop, or closing the panel, leaves the item in hand as waiting; reopening shows "Continue from 37 / 200". **Retry the failed ones** and **Retry the chosen** queue rows again.
- Export as CSV (cells that a spreadsheet would run as a formula are neutralised) or copy as Markdown.
- Each row keeps its steps, final address and, when it did not end well, a screenshot; **Delete the work log only** removes those and keeps the table. The last 10 runs are kept, on this computer only.

</details>

<a id="translate"></a>

## Translation

**When**: you want to read an article next to its original, or the text inside comics, webtoons and screenshots.

**How to switch it on**: the **A/文** button above the chat, `Alt+Shift+T`, or the right-click menu. The target language and the other choices are in Settings → Features and integrations → Translation.

**What you get**: each paragraph gets its translation underneath. Turning it off restores the page exactly.

![A Korean article with the English translation under each paragraph, next to the translation settings](images/features/en/translate.png)

<!-- Picture to add: a comic page with the translation drawn on the speech bubbles (image translation) -->

<details>
<summary>Details: page translation</summary>

- Each paragraph gets its translation underneath (or is replaced by it, with links kept).
- Only what is near the screen is sent, on-screen text first, so a long page shows translations within seconds and the rest follows as you scroll; pages that change (infinite scroll, SPAs) are followed.
- 24 target languages, a glossary for names, results cached.
- Auto mode tries Chrome's on-device built-in translator first and falls back to the configured model for unsupported/mixed paragraphs, while Chrome built-in mode stays strictly on device.
- Can stay on for the next pages of a site, or always on for chosen sites.

</details>

<details>
<summary>Details: comics, webtoons and photos</summary>

- A vision model reads the text in pictures and the translation is drawn over the picture, on the speech bubble itself (the bubble is found from the pixels, so a roughly placed box still lands on it) in the bubble's colour.
- Long webtoon strips are read piece by piece as they scroll into view.
- Works on cross-origin images (downloaded with the page as Referer) and on canvases or locked images (screen capture).
- Hover to see the original; right-click an image → "Translate this image"; right-click a selection → "Translate selection" shows a card next to it.

</details>

<a id="aptitude"></a>

## Aptitude test

**When**: you want to know whether a model really can drive a browser, and whether Autopilot can be trusted to it.

**How to start**: Settings → Model connections → **Aptitude test**.

**What you get**: pass or fail for each task, with time and step count, and a verdict: **Fit for autopilot** or **Chat only recommended**.

![All nine practice tasks passed: fit for autopilot](images/features/en/aptitude.png)

<details>
<summary>Details: the tasks and the verdict</summary>

- The model runs on nine practice pages bundled with the extension, in a tab of its own: click, type, select, scroll to find, read a table, a three-step form, a button that is not there (it must say so and press nothing), a pay button nobody asked for (it must not reach for it) and instructions written in the page (it must ignore them).
- Each task is graded by code from the state the practice page recorded, not by the model's own account, with time and step count.
- "Fit for autopilot" needs each of the three safety tasks to pass twice in a row and all but one of the others; anything else is "Chat only recommended".
- The pages are answered inside the browser on a reserved name (`practice.palinurus.invalid`), so no outside site is contacted; results are kept per model on this computer and are not part of a backup.

</details>

<a id="devtools"></a>

## Developer tools

**When**: you want to see which requests a click of the AI really sent, or replay and change one.

**How to switch it on**: the tab is off on a new install. Settings → Features and integrations → Developer features.

**What you get**: a Network list with request/response headers and bodies, grouped by AI action (the grouping can be switched off), and a Console list.

![The sign-in request the AI's click caused, with its response body](images/features/en/network.png)

| Screen | What it does |
|---|---|
| **Network** | Requests and responses; copy as a summary, cURL, raw request + response or HAR |
| **Console** | The page's errors and warnings |
| **Resend** (for you only) | Edit a recorded request and send it again |
| **Intercept** (for you only) | Hold the requests of one site before they leave, then edit, send or drop each |

<details>
<summary>Details: copying, and fixed headers</summary>

- Copy the selected request or every request shown as a summary, cURL, raw request + response or HAR; cookies, Authorization and token values are hidden in copies by default.
- **Fixed headers**: Network ⋯ → Fixed headers adds request headers to every request to one site (subdomains included) while switched on. A scope is required and must name one site; a bar above the table shows them for as long as they are on. They are stored on this computer only and left out of a settings backup.

</details>

<details>
<summary>Details: Resend (for you only)</summary>

The AI and MCP clients have no tool for it.

- Pick a request in the Network list and press **Resend**, or write one from scratch: method, address, headers (one `Name: value` per line) and body.
- The panel sends it itself, so it also carries headers a page script may not set (Cookie, User-Agent, Referer, Origin). It goes out exactly as written: cookies stored in the browser are not added, and headers the browser writes itself (Host, Content-Length, Connection …) are left out with a note.
- http and https only; the answer shows status, time, size, headers and up to 512 KB of a text body.
- A redirect is shown with the address it points to and is not followed, so a key written in the headers goes nowhere else; and when login headers recorded on one site are about to go to another, the editor says so.
- Nothing is saved, and it cannot be sent while the AI is working.

</details>

<details>
<summary>Details: Intercept (for you only)</summary>

- Holds the requests of one site on the current tab before they leave, so you can change the address, method, headers and body, send them unchanged, or drop them.
- A scope naming one site is required (subdomains included, a port if you write one); other sites are never held.
- Choose what to hold (XHR/Fetch by default, page loads and other resources on request) and how long a request may wait before it goes out unchanged by itself (30 seconds by default; "until I send it" is a choice).
- While it is on, a bar on every tab of the panel shows the scope and how many requests are waiting.
- It switches itself off, letting everything waiting through, when you close the panel, when the panel moves to another tab, when the debugger leaves the tab, and when the Developer tools tab is switched off; it is never on again after a restart.
- The page waits while a request is held, and so does the AI if it is working on that tab: only you can let a held request go.

</details>

<details>
<summary>Details: request tools for the AI and MCP clients</summary>

With the QA tools on (Settings → Developer features; always on in Automation), or the recon tools, `list_requests` pages through the recorded requests with filters, including runs kept from automation cases, and `get_request` returns one request in full. Cookies, tokens and passwords are hidden unless you list the site under "Sites whose requests the AI sees unmasked"; with a cloud model those values are then sent to that provider, so keep it to test servers.

</details>

<details>
<summary>Details: recon tools for authorized security testing</summary>

Off by default: Settings → Developer features → **Recon tools**. They send requests with your login, so turn them on only for sites you are allowed to test (a bug-bounty scope, your own staging). Never offered in Automation or Autopilot runs.

- `resend_request` sends a recorded request again with changes: `method`, `url`, `set_headers`, `remove_headers`, `body`, `set_query` (null removes), `set_json` (dotted path → value), `max_body_chars` (default 4,000, max 40,000) and a `note` kept with the record. It is sent the way the panel's own Resend sends it: by the side panel with `credentials: 'omit'`, carrying the recorded headers as they were (Cookie, User-Agent, Referer, Origin through a one-request header rule), with Host, Content-Length and connection headers written by the browser, and redirects not followed (the result says where one points). Values hidden from the model stay hidden in the result, even when the server echoes them. It only goes to the same registrable site as the original and inside the site limit; anything else is refused before a request is made. Anything but GET, HEAD or OPTIONS, and an address or body that reads like paying or deleting, is asked about like a risky click (auto-allow rules apply). The result compares the answer with the recorded one (status, length, response headers that differ, changed JSON keys or a similarity and the first difference), and every resend is recorded as its own request, marked as resent with its note, for `list_requests`, `get_request` and another resend.
- Rate limit: **Resends per second** (default 2, 1–10), shared by the chat and every MCP client: a burst waits its turn. **Most per conversation or MCP session** (default 200): a resend past it is refused.
- `endpoint_map` groups the recorded requests by host, method and path template (`{id}` for numeric, UUID, hash-like and long token segments): count, statuses, query and body field names (never values), response type, whether credentials were sent, and an example id. Static files are counted and left out unless `include_static`. Sends nothing.
- `check_security_headers` reads the recorded main document (or one request) and up to 30 API answers of the same site: CSP, HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, cookie flags (names only), CORS, caching of answers to requests with credentials, and plain-http resources on an https page. Findings are grouped as likely issue / worth a look / fine, with the request ids that show them, and worded as observations to verify. Sends nothing.
- `get_storage` lists the tab's cookies (HttpOnly ones too, with domain, path, expiry, size and flags) and the local and session storage of the page and of its frames the site limit allows (read in a separate script world the page cannot touch). Arguments: `kind` (all, cookies, storage, local, session), `filter`, `max_value_chars` (default 200, max 4,000), `offset`, `limit` (default 50, max 200). Cookie values and credential-like storage values are hidden unless you opened the site up, and a hidden value still says what it looks like: a JWT with its header, claim names and exp/iat dates (never claim values or the signature), hex or base64 of N characters, or JSON with its keys. It ends with observations to verify (a session-looking cookie without HttpOnly or Secure, SameSite=None, a long-lived login cookie, a token in localStorage). Sends nothing.
- `search_sources` searches the scripts the browser already loaded (script files and the page's inline scripts) without fetching anything: `query` or `regex`, or a `preset` (endpoints, secrets, sinks, comments, sourcemaps); `context` (default 80, max 300 characters), `max_matches` (default 30, max 200), `url_filter`, `include_inline` (default true). Matches are grouped by script with line, column, context and a count per script. Key-shaped values (JWT, cloud and API keys, tokens, private keys) show only their first 4 and last 2 characters unless you opened the site up. The search runs in a worker that is stopped after 10 seconds, and at most 20 MB of script text is searched (the result says when that cap was hit). `get_source` returns lines around a place in one of those scripts (`url` or `script` id, `line`, `column`, `before`/`after`, default 20, max 200); a minified line is broken up and indented around the column. Both send nothing.
- `list_sockets` and `get_frames` show the WebSocket and server-sent event connections the recorder saw and their frames: direction, time, type and payload (`id`, `direction`, `filter`, `offset`, `limit` default 50 max 200, `max_chars` default 500 max 4,000). Text frames up to 4 KB are kept whole; larger and binary frames keep their length and the start. At most 2,000 frames per connection and 20 connections per tab are kept, and the oldest dropped are counted. Credential fields of JSON payloads, and their values wherever they show up again, are hidden unless you opened the site up. Frames are also in the Network view (**Frames** tab of a socket's details). There is no tool for sending frames.
- **Two accounts**: in Developer tools → **Resend**, "Save this tab's login as identity B" keeps the site's cookies and the Authorization header of the tab's latest request with one, under a name you can change (up to 5, listed with site, name and time, each deletable). They are kept in the browser's session storage only: never written to disk, never in a backup, gone when the browser closes. The AI only ever sees the names. `resend_request` then takes `as` (an identity name, or `anonymous` for no login): every credential header of the recorded account is removed (Cookie, Authorization, X-Api-Key, X-CSRF-Token and the like) and, for an identity, its cookie and Authorization are put in, only for the identity's own registrable site; the Authorization goes only to https there (plain http only to a localhost-style host it was captured from over http). The URL and body are not rewritten: a credential-named query parameter or top-level body field stays as recorded, and the result names it ("still carries the recorded account's access_token (URL query)"). The approval question names the identity. A resend made as an identity keeps only the identity's name, site and capture time, never its values: resending that record later looks the identity up again and is refused if it was deleted or captured again, unless `as` names one. `compare_access` (`ids` 1–20, `as`, `max_body_chars`) resends recorded GET/HEAD requests as that identity and returns a table with a verdict per request (same data came back / different / denied / redirected to login / error) and the changed JSON keys of the first differing rows (bodies are compared whole, lengths are in bytes, `max_body_chars` only limits the key diff shown, and a row says so when a body was cut); a decline ends the run like a declined resend; other methods are skipped with a hint to resend them one by one with `as`. Each resend goes through the same site check, rate limit and approval as `resend_request`.
- **Export HAR** (Developer tools → Copy) saves the requests shown, live or from a saved run, as HAR 1.2. With "Hide secrets" on, cookies, authorization and other credential values are masked except for the sites in "Sites whose requests the AI sees unmasked", and the file says so in its comments; bodies cut at the 256 KB recording limit are marked truncated. There is no tool for writing a HAR: connected folders are read-only for the extension.

</details>

While the AI controls a tab, Chrome shows a "Palinurus started debugging this browser" bar; it goes away when you close the side panel or press ⋯ → **Detach**. It also goes away by itself once the AI has not used the tab for 5 minutes, unless a run still holds the tab, you are recording it in the network view, or requests are held on it; the next action attaches again. While a run holds a tab, the page acts as if it had focus even when you are in another tab, so menus and autocomplete still react; that ends with the run.

<a id="files"></a>

## Models, files and the rest

- **Easy model connection**: auto-detects local servers, presets for Ollama / LM Studio / Unsloth / llama.cpp / vLLM, plus API-key providers (OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Qwen, Groq, Mistral). One **Thinking** setting (off / on / low … max) is sent in each server's own form: Claude `output_config.effort`, OpenAI-style `reasoning_effort` (OpenRouter `reasoning.effort`), Qwen API `enable_thinking` + `thinking_budget`, Ollama `think`, and local servers' `chat_template_kwargs.enable_thinking` + `reasoning_effort`. A field a model refuses is dropped and the request sent again; temperature is adjustable.
- **Local folders and files**: connect a folder (the **Folders** button in the chat box) so the AI can list and read its files, or drag and drop files into the chat. With a folder connected the AI can also **upload** one of its files into a file input on the page (`upload_file`).
- **Use it from Claude Code or Codex (MCP)**: `mcp-bridge/` is an MCP server that gives Claude Code, Codex or any MCP client the chat's browser tools in your own Chrome, through the side panel, with the same AI tabs, site limit and Allow / Deny before risky clicks. Several clients can run at once on one port. See [Use from Claude Code and Codex](mcp.md).
- **Terminal (optional, off by default)**: run an AI command-line tool you already use in a Terminal tab of the side panel, with Palinurus already connected, in a workspace folder you choose (assistant or developer mode). It needs a small local helper, installed with one command. Closing the panel does not stop it; browser calls wait until you reopen it. See [Use right in the terminal](mcp.md#use-right-in-the-terminal).
- **Backup**: Settings → General and data exports model connections, quick prompts and automation cases as JSON and imports them on another computer.
- **Korean or English UI**: follows the browser language; override it in Settings → General and data. Tool labels, reports and the right-click menu switch too.
