# Use from Claude Code and Codex (MCP)

[← README](../README.md)

`mcp-bridge/` is an MCP server that lets Claude Code, Codex or any other MCP client use Palinurus's browser tools (`get_page`, `click`, `type`, `navigate`, `screenshot`, `get_html`, `load_all`, `search_text`, `run_steps`, `fill_form`, `ask_page`, `list_images`, `view_images`, `view_hidden`, `list_tabs`, `check_links`, `inspect_request`, `list_requests`, `get_request`, and when turned on the recon tools `resend_request`, `endpoint_map`, `check_security_headers`, `get_storage`, `search_sources`, `get_source`, `list_sockets`, `get_frames`, `compare_access`, …) in your own Chrome:

```
Claude Code / Codex ─(MCP over stdio)─> mcp-bridge ─(WebSocket on 127.0.0.1 + token)─> side panel ─> the chat's tools
```

## Connect

You need three things.

- **The Palinurus extension installed in Chrome.** If it is not, start with [Install in the README](../README.md#1-install). The repository folder you cloned there is the one used below.
- **Node.js 22.18 or later.** Check with `node -v` in a terminal. From that version Node runs the bridge's TypeScript directly, so there is no build step.
- `npm install` run once at the repository root (you did when you built the extension; it installs the bridge's dependencies too).

### 1. Turn on the MCP connection in the extension

In the side panel open **Settings** → **Features and integrations**, unfold **Developers and integrations** at the bottom and turn on **MCP connection (Claude Code · Codex)** (it is off by default). A pairing token is created, and under it appear a one-line command for Claude Code with the token filled in and the config for Codex. The token is hidden on screen, but **Copy** takes the real one. The port is 18741 unless you change it (the port in the picture is an example).

![Settings → Features and integrations with the Developers and integrations block unfolded, the MCP connection turned on and the command with the token filled in](images/features/en/mcp-setup.png)

### 2. Register it with the client

**Claude Code**: **Copy** the command line from the screen in step 1, paste it into a terminal, and change only the path to where you cloned the repository. Written by hand it is the line below, where `<token>` is the pairing token from Settings.

macOS · Linux

```bash
claude mcp add palinurus --scope user -e PALINURUS_TOKEN=<token> -e PALINURUS_PORT=18741 -- node /path/to/palinurus/mcp-bridge/src/index.ts
```

Windows (PowerShell)

```powershell
claude mcp add palinurus --scope user -e PALINURUS_TOKEN=<token> -e PALINURUS_PORT=18741 -- node C:\path\to\palinurus\mcp-bridge\src\index.ts
```

This keeps the token in Claude Code's user settings, so no environment variable is needed and it works in every project. Start Claude Code again after registering.

> **If it does not work from the terminal inside the Claude desktop app**, open the operating system's own terminal (PowerShell on Windows) and run the same command there. Then quit the app completely and start it again.

<details>
<summary>Keep it in the project's <code>.mcp.json</code> (token in an environment variable)</summary>

```json
{
  "mcpServers": {
    "palinurus": {
      "command": "node",
      "args": ["/path/to/palinurus/mcp-bridge/src/index.ts"],
      "env": { "PALINURUS_TOKEN": "${PALINURUS_TOKEN}", "PALINURUS_PORT": "18741" }
    }
  }
}
```

Claude Code fills `${PALINURUS_TOKEN}` from the environment, so the file can be committed without the token. On macOS and Linux put `export PALINURUS_TOKEN=…` in `~/.zshrc`; on Windows run `setx PALINURUS_TOKEN "…"` in PowerShell.

An environment variable is seen **only by programs started after it was set**. Open a new terminal and start Claude Code from it. A terminal or app that was already running (the Claude desktop app and its built-in terminal included) does not get the new value, and the Palinurus tools do not appear. On Windows, if restarting the app is not enough, sign out and back in.

</details>

**Codex**: `~/.codex/config.toml`

```toml
[mcp_servers.palinurus]
command = "node"
args = ["/path/to/palinurus/mcp-bridge/src/index.ts"]
# A pay / delete / send click waits for your answer in the side panel; Codex's default is 60 s.
tool_timeout_sec = 600

[mcp_servers.palinurus.env]
PALINURUS_TOKEN = "<token from Settings → Features and integrations → MCP connection>"
PALINURUS_PORT = "18741"
```

On Windows write `\` in the path as `\\`, or use `/`. To keep the token in your shell instead, drop it from the `env` table and add `env_vars = ["PALINURUS_TOKEN"]` under `[mcp_servers.palinurus]`. `codex mcp add palinurus --env PALINURUS_TOKEN=<token> -- node /path/to/palinurus/mcp-bridge/src/index.ts` writes the same entry (add `tool_timeout_sec` by hand).

### 3. Check the connection

Run the client **with the side panel open** in Chrome. When it connects, the **MCP** button at the top of the panel gets a green dot and the status in Settings turns to **Connected**. The **Activity log** under it records which client did what in which tab, how long it took and how it ended. Try asking the client for the title of the current tab.

![The MCP button with a green dot and the status reading Connected](images/features/en/mcp-connected.png)

### When it does not connect

| What you see | What to do |
|---|---|
| No MCP connection in Settings | **Developers and integrations** at the bottom of **Settings → Features and integrations** is folded. Click it. |
| The panel stays at "Waiting for the bridge" | The client did not start the bridge. Check that the client was restarted, that `claude mcp list` shows palinurus as connected, that the path is the real `mcp-bridge/src/index.ts`, that `node -v` is 22.18 or later, and that both sides use the same port. |
| The client has no Palinurus tools | The token did not reach the bridge. If you registered with `.mcp.json` and an environment variable, open a new terminal and start the client from it, or switch to `claude mcp add … -e PALINURUS_TOKEN=<token>` above. |
| "The bridge has a different token" | Copy the token from Settings again, put it in the client's config and restart the client. After **New token**, every client needs the new one. |
| It worked, then dropped | Closing the side panel ends the connection. Open the panel again and it resumes. |

## Use right in the terminal

Instead of wiring a client up by hand, you can run an AI command-line tool you already use **in a Terminal tab of the side panel**. The terminal is optional and off by default. The tool starts with Palinurus already connected, so there is no token to copy.

It needs a small local program, the **helper** (`palinurus-helper`), which starts the tool, passes its screen to the panel and serves the browser tools to it. It runs on your computer only; Palinurus runs no server.

1. **Install the helper** (macOS). Paste this into a terminal:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh
   ```

   It downloads the helper for your Mac, verifies its SHA-256 checksum against the release's `SHA256SUMS`, signs it ad hoc on your Mac if it has no valid signature (Apple Silicon needs one), and registers it with Chrome. `curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh -s -- --uninstall` removes the helper and its registration (your workspace folders, `workspaces.json` and the audit log are kept).
2. **Turn the terminal on**: Settings → **Terminal (Beta)** → **Enable the side panel Terminal tab**. Chrome asks to let the extension talk to a native app; this is the optional `nativeMessaging` permission, asked for only now and only for this. Without the helper, every other feature works as before.
3. **Pick a workspace.** A workspace is one folder, and each has its own mode and its own memory and tasks, which do not mix. Add a folder in Settings → Terminal → **Workspaces**, then choose a workspace, an agent and a view mode (**Background**: the agent's tabs sit in a collapsed tab group; **View**: the working tab is brought to the front) in the Terminal tab.

   | | Assistant mode | Developer mode |
   |---|---|---|
   | Folder | Any folder; it holds the rules, memory and tasks the assistant uses | Your project folder; nothing is added to it |
   | Personal info cards | On | Off |
   | Network and console raw-text tools | Ask each time | On |
   | Shell | Asks each time | As the tool's own approvals say |
   | Agents | Claude Code | Claude Code, Codex (experimental) |

4. **Ask for something.** Claude Code is connected automatically for this session only, and anything you registered with it yourself stays as it was. **Codex** is experimental, developer mode only: it is connected the same way, but its permission rules are not set up for you. Palinurus never starts a tool in a mode that skips its approvals.

Closing the side panel does not stop the tool. A browser call made while the panel is closed waits, the toolbar badge shows `!`, and opening the panel carries on. **End** (or quitting Chrome) stops everything. The browser tools follow the same rules as everywhere else: the AI tabs, the site limit and Allow / Deny before risky clicks. Actions are recorded in a local audit log that holds no values. Only one session is active at a time.

## Use from an outside IDE with `palinurus-helper mcp`

An editor or a terminal that is not the panel's can use the same helper as its MCP server instead of `mcp-bridge/`. Register the command `palinurus-helper mcp` (installed at `~/Library/Application Support/Palinurus/bin/palinurus-helper`) with the token and port from step 1 above, as the `node …/index.ts` command is registered in step 2. It speaks the same protocol as the Node bridge ([bridge protocol](bridge-protocol.md)), shares port 18741 with it and needs no Node.js.

Outside the panel's terminal you get **the browser tools only**. The `Task` and memory tools (`task_*`, the workspace memory) and the personal-info tools exist only in a terminal session started from the panel, because they need that session's workspace.

## More

**Both at once.** Every client starts its own bridge process. The first one opens the port and becomes the hub. Later ones find the port taken and join the hub as relays with the same token. Claude Code and Codex, or several sessions of either, therefore run at the same time on one port and one side panel. When the client that holds the port exits, another bridge takes it over within a second and the panel reconnects. Give every client the same token and port.

**What applies to the clients** (the same as in the chat):
- Tabs: the AI tabs above the chat, meaning the tabs you picked, or the tab you were viewing when the first call came. `list_tabs`, `switch_tab` and `open_tab` stay within them. Each client keeps its own current tab and its own last snapshot, so `<page_changes>` results never refer to a page that client has not seen.
- The site limit and the link-check switch (Settings → Site limit).
- A click on a pay / buy / delete / send control, or Enter on such a form, waits for **Allow / Deny**. The bar appears above every tab of the panel, and a system notification is shown too. A denial returns an error telling the client not to retry. The "Ask before clicking…" switch in Settings → Agent covers the chat and the clients alike.
- `run_steps` and `fill_form` ask about each risky step like a single call (the bar names the step); a denied step ends the run as denied. `ask_page` is offered when a model connection exists and reads with the reader model chosen in Settings → Model.
- A CAPTCHA or bot check after an action shows a notice in the panel with a **Go to tab** button and a notification; the call waits up to 10 minutes for you to solve it, then returns the fresh page or says it is still there. The client is told never to try to solve it.
- Calls run one at a time. While a chat or automation run is using the browser, calls are refused with a "busy" message.
- `web_search` and `present_table` are not offered, because the clients search the web and show tables themselves. `load_all`'s collected text and `list_images`' ids are kept per client: two clients on one tab do not see each other's, and a client's are dropped when it disconnects. Results are text, except `screenshot` (also `overview: true` for a whole long page in one image, laid out in columns for long pages, with `overview_page` for the next image, and `part`/`parts` for screen-height pieces), `view_images` (one contact sheet of the chosen images), `view_hidden` (one picture of every form field a person cannot see: a crop of the page around each with a numbered outline, and the texts the page wrote; it also lists them as text) and image files read with `read_file`, which return images.

**Security.** The bridge listens on 127.0.0.1 only and refuses WebSocket connections from web page origins. Before anything else, the panel and each bridge prove that they know the token with an HMAC-SHA256 over both sides' nonces. The token itself never crosses the wire. A program squatting on the port therefore cannot make the panel act, and a web page cannot pose as the panel. The connection works only while the side panel is open, because Chrome stops the service worker when it is idle. After **New token** in Settings, update the token in every client config.
