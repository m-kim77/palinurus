# Use from Claude Code and Codex (MCP)

[← README](../README.md)

`mcp-bridge/` is an MCP server that lets Claude Code, Codex or any other MCP client use Palinurus's browser tools (`get_page`, `click`, `type`, `navigate`, `screenshot`, `get_html`, `load_all`, `search_text`, `run_steps`, `fill_form`, `ask_page`, `list_images`, `view_images`, `list_tabs`, `check_links`, `inspect_request`, `list_requests`, `get_request`, and when turned on the recon tools `resend_request`, `endpoint_map`, `check_security_headers`, `get_storage`, `search_sources`, `get_source`, `list_sockets`, `get_frames`, `compare_access`, …) in your own Chrome:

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
    "palinurus": {
      "command": "node",
      "args": ["/path/to/palinurus/mcp-bridge/src/index.ts"],
      "env": { "PALINURUS_TOKEN": "${PALINURUS_TOKEN}", "PALINURUS_PORT": "18741" }
    }
  }
}
```

Claude Code fills in `${PALINURUS_TOKEN}` from your environment (`export PALINURUS_TOKEN=…` in `~/.zshrc`), so the file can be committed without the token. To keep it out of the project entirely, register it for your user instead:

```bash
claude mcp add palinurus --scope user -e PALINURUS_TOKEN=<token> -e PALINURUS_PORT=18741 -- node /path/to/palinurus/mcp-bridge/src/index.ts
```

**Codex**: `~/.codex/config.toml`:

```toml
[mcp_servers.palinurus]
command = "node"
args = ["/path/to/palinurus/mcp-bridge/src/index.ts"]
# A pay/delete/send click waits for your answer in the side panel; Codex's default is 60 s.
tool_timeout_sec = 600

[mcp_servers.palinurus.env]
PALINURUS_TOKEN = "<token from Settings → MCP connection>"
PALINURUS_PORT = "18741"
```

To keep the token in your shell instead, drop it from the `env` table and add `env_vars = ["PALINURUS_TOKEN"]` under `[mcp_servers.palinurus]`. `codex mcp add palinurus --env PALINURUS_TOKEN=<token> -- node /path/to/palinurus/mcp-bridge/src/index.ts` writes the same entry (add `tool_timeout_sec` by hand).

**Both at once.** Every client starts its own bridge process. The first one opens the port and becomes the hub. Later ones find the port taken and join the hub as relays with the same token. Claude Code and Codex, or several sessions of either, therefore run at the same time on one port and one side panel. When the client that holds the port exits, another bridge takes it over within a second and the panel reconnects. Give every client the same token and port.

**What applies to the clients** (the same as in the chat):
- Tabs: the AI tabs above the chat, meaning the tabs you picked, or the tab you were viewing when the first call came. `list_tabs`, `switch_tab` and `open_tab` stay within them. Each client keeps its own current tab and its own last snapshot, so `<page_changes>` results never refer to a page that client has not seen.
- The site limit and the link-check switch (Settings → Site limit).
- A click on a pay / buy / delete / send control, or Enter on such a form, waits for **Allow / Deny**. The bar appears above every tab of the panel, and a system notification is shown too. A denial returns an error telling the client not to retry. The "Ask before clicking…" switch in Settings → Agent covers the chat and the clients alike.
- `run_steps` and `fill_form` ask about each risky step like a single call (the bar names the step); a denied step ends the run as denied. `ask_page` is offered when a model connection exists and reads with the reader model chosen in Settings → Model.
- A CAPTCHA or bot check after an action shows a notice in the panel with a **Go to tab** button and a notification; the call waits up to 90 s for you to solve it, then returns the fresh page or says it is still there. The client is told never to try to solve it.
- Calls run one at a time. While a chat or automation run is using the browser, calls are refused with a "busy" message.
- `web_search` and `present_table` are not offered, because the clients search the web and show tables themselves. `load_all`'s collected text and `list_images`' ids are kept per client: two clients on one tab do not see each other's, and a client's are dropped when it disconnects. Results are text, except `screenshot` (also `overview: true` for a whole long page in one image, laid out in columns for long pages, with `overview_page` for the next image, and `part`/`parts` for screen-height pieces), `view_images` (one contact sheet of the chosen images) and image files read with `read_file`, which return images.

**Security.** The bridge listens on 127.0.0.1 only and refuses WebSocket connections from web page origins. Before anything else, the panel and each bridge prove that they know the token with an HMAC-SHA256 over both sides' nonces. The token itself never crosses the wire. A program squatting on the port therefore cannot make the panel act, and a web page cannot pose as the panel. The connection works only while the side panel is open, because Chrome stops the service worker when it is idle. After **New token** in Settings, update the token in every client config.
