# Palinurus bridge protocol (Hub / Relay)

This document fixes what the Node bridge (`mcp-bridge/`) does today, so that a second implementation
(the Go `palinurus-helper mcp`, 0.1.3) can share port `127.0.0.1:18741` with it. Everything below is
read from the code; each item names its source as `file:line`. Where the code is ambiguous or two
files disagree it says **Observed behavior / Open question**. Things 0.1.3 adds are marked **0.1.3**.

Paths: `P` = `mcp-bridge/src/protocol.ts`, `H` = `mcp-bridge/src/hub.ts`, `R` = `mcp-bridge/src/relay.ts`,
`B` = `mcp-bridge/src/bridge.ts`, `S` = `mcp-bridge/src/server.ts`, `I` = `mcp-bridge/src/index.ts`,
`L` = `src/lib/bridge/link.ts` (the extension's side).

## 1. Parties and transport

| Party | What it is | Connects as |
|---|---|---|
| **Panel** | The extension's side panel (`L`). One at a time. | WebSocket client, role `panel` |
| **Hub** | The first MCP bridge process to get the port. Owns the panel connection. | WebSocket server |
| **Relay** | Any later bridge process (another MCP client, or a Go helper). | WebSocket client, role `relay` |

- Transport: WebSocket, text frames, one JSON object per frame, on `ws://127.0.0.1:<port>/` (H:115 listen, R:37).
  The port is `PALINURUS_PORT` (1024–65535) or 18741 (I:17-23, P:21).
- Binding is `127.0.0.1` only (H:115). Plain HTTP requests get `426` and a text body (H:86).
- Max frame payload 64 MiB on both ends (H:15, R:37).
- Origin check at upgrade: a request with an `Origin` header that does not start with `chrome-extension://`
  gets `HTTP/1.1 403 Forbidden` and the socket is closed (H:92-96). No `Origin` (Node relays) is allowed.
  The token is still required in both cases.
- A frame that is not a JSON object (not JSON, an array, `null`) is `parse() === null` (H:27-34). On the hub that closes
  the socket with 4004 (H:172); on the relay it is ignored (R:68-69).
- Keepalive: the hub sends a WebSocket ping every 15 s and terminates any socket that did not pong
  since the last ping (H:17, H:266-273). Peers need only answer pings (every WebSocket stack does).
- Close codes (P:26-35):

| Code | Name | Meaning |
|---|---|---|
| 4001 | `auth` | The other side's proof was wrong |
| 4002 | `busy` | A panel is already connected to this hub |
| 4003 | `version` | Different protocol versions |
| 4004 | `protocol` | A message that does not belong here (not JSON, bad first message, handshake timeout, bad tool list) |

Unknown message types, and unknown fields, are treated by each side as described in §9.

## 2. Role decision (which process becomes Hub)

Implemented in `Bridge.establish()` (B:97-144). Loop until closed:

1. Try to `listen` on `127.0.0.1:<port>` (B:105). Success: this process is the **Hub** (B:107-109).
2. Error other than `EADDRINUSE` (B:112): `problem = "The Palinurus bridge cannot listen on 127.0.0.1:<port>: …"`, wait 5 s, retry (B:113-116).
3. `EADDRINUSE`: try to **join** as a Relay (B:120-122). Success: this process is a **Relay** (B:124-132).
4. Join failed (B:133-139): `problem` is set to the error text.
   - kind `refused` (nothing listens now, or the hub closed the socket before ready): retry at once after `100 ms + random(0..100) ms` (B:138, jitter B:14).
   - any other kind (`auth`, `version`, `not-bridge`): log the problem and retry after 3 s (B:137-138).

There is no lock file; the OS port bind is the arbiter. A process with no token (shorter than 32 chars,
`MIN_TOKEN_LENGTH` P:23) never listens or joins: `start()` only logs (B:55-59), and every call returns
`NO_TOKEN` as an error (B:64).

## 3. Handshake (panel ↔ hub, relay ↔ hub)

The pairing token never crosses the wire. Each side proves it knows the token with an HMAC over both nonces.

```
hub                                   peer (panel or relay)
 |  ── hello {v, nonce_h} ───────────▶ |
 |  ◀── auth {role, nonce_p, proof_p} ─ |   proof_p = HMAC(token, role, nonce_h, nonce_p)
 |  ── ready {proof_h} ──────────────▶ |   proof_h = HMAC(token, "hub", nonce_h, nonce_p)
 |  (peer checks proof_h; if wrong it closes)
```

**`hello`** (hub → peer, sent as soon as the socket is accepted: H:169)
```json
{ "type": "hello", "v": 1, "nonce": "9f2c4a…(32 hex)" }
```
| Field | Type | Notes |
|---|---|---|
| `v` | number | `PROTOCOL_VERSION` = 1 (P:20). |
| `nonce` | string | `randomHex(16)` = 32 lower-case hex chars (P:88-90, H:161). Peers accept hex of length 16–128 (`validNonce`, P:112-114). |
| `caps` | string[] | Optional. `lane-proof`: the hub forwards a relay's call with its `tcall`/`targs`/`lproof` untouched. `handover`: the hub steps down when a relay with a higher `build` sends `{type:"handover", build}`. The Node bridge offers both; the Go helper's hub (`palinurus-helper mcp`) offers `lane-proof` only. |
| `build` | number | Optional. `BRIDGE_BUILD`, raised when what a hub forwards or checks changes. |
| `pid` | number | Optional. The hub's process id, shown in the panel's stale-hub notice. |

A hub that sends no `caps` predates these fields. The panel treats a hub without `lane-proof`, or with a `build` below `MIN_HUB_BUILD`, as stale: relayed lanes get no tab there, so it says which process to restart.

**`auth`** (peer → hub: H:176)
```json
{ "type": "auth", "role": "relay", "nonce": "…", "proof": "…(64 hex)" }
```
| Field | Type | Notes |
|---|---|---|
| `role` | `"panel"` \| `"relay"` | Anything else: close 4004 (H:176). |
| `nonce` | string | Same format as above; invalid: close 4004. |
| `proof` | string | See below. |

**Proof** (P:96-101): `hex(HMAC-SHA256(key = UTF-8 token, data = UTF-8 string))`, lower-case hex, 64 chars, where the data is
four lines joined by `\n`:
```
browser-pilot/<PROTOCOL_VERSION>
<who>
<hub nonce>
<peer nonce>
```
`<who>` is `hub` for the hub's proof, else the peer's role. The first line is literally `browser-pilot/1` (the extension's
earlier name; P:99). Proofs are compared in constant time (`sameProof`, P:104-109).

**`ready`** (hub → peer: H:189)
```json
{ "type": "ready", "proof": "…(64 hex)" }
```

Hub rules, in order (H:160-193):
- A 5 s timer starts at accept; if the handshake is not complete the hub closes with 4004 `handshake timeout` (H:167). **Open question:** the timer is cleared only when the handshake succeeds (H:188) or the socket closes (H:168), so a peer that is slow while computing a proof for more than 5 s is cut off; not a real issue.
- First message must be exactly one well-formed `auth` (H:176): otherwise close 4004. A second message before the hub answered is also 4004 (`authing`).
- Proof wrong: log `refused a <role>: wrong token`, close **4001** (H:179-182).
- Role `panel` and a panel is already attached: close **4002** (H:186). (This check comes after the proof check, so a wrong-token second panel gets 4001.)
- Otherwise: send `ready`, then attach (H:189-191). A panel gets nothing more until it sends `tools`; a relay immediately gets a `tools` message (§4).

Peer rules:
- **Relay** (R:71-86): on `hello`, if `v != 1` it fails with kind `version` (no close code is sent; it terminates the socket, R:44). Invalid nonce: kind `not-bridge`. It answers `auth`. On `ready`, if the proof does not match it fails with kind `auth`; otherwise it is joined. Any other message before ready: kind `not-bridge`. A 4 s overall join timer (`JOIN_MS`, R:14, R:47) gives kind `not-bridge` ("not a Palinurus bridge"). Closing before ready: code 4001 → `auth`, 4003 → `version`, anything else → `refused` (R:53-59).
- **Panel** (L:96-111): `hello` with `v != 1` → close 4003 and show "refused: version"; invalid nonce → close 4004; `ready` with a wrong proof → close 4001 and show "refused: hub-auth"; any other pre-ready message → close 4004. After a valid `ready` the panel sends its `tools` message (L:108). It runs a call only from a socket whose hub proved the token (L:46, L:74).
- **Observed behavior:** `hello` handling in the panel requires `!expected` (L:97), so a second `hello` closes with 4004; the relay has no such guard (a second `hello` would re-derive `expected`). Not relied upon.

Panel retry delays after a close (L:37, L:126-129): `waiting` 2 s, `auth` 10 s, `hub-auth` 10 s, `busy` 5 s, `version` 15 s. The panel treats close codes 4001/4002/4003 as refusal reasons; any other close is "waiting".

## 4. Tool list

Tools are defined by the panel and offered to every MCP client; the bridge only passes them on.

**`tools`, panel → hub** (L:108, L:71; H:228-231)
```json
{ "type": "tools", "tools": [
  { "name": "get_page", "description": "Get the page", "parameters": { "type": "object", "properties": {} } }
] }
```
| Field | Type | Notes |
|---|---|---|
| `tools[].name` | string | required |
| `tools[].description` | string | required |
| `tools[].parameters` | object | JSON Schema, required (`validTools`, H:41-45) |

The panel sends it right after `ready` and again whenever its list changes (L:69-72). A list that fails `validTools` (not an
array, or a tool missing name/description/parameters) closes the panel with 4004 `bad tool list` (H:230). An empty array is valid.
Tool objects are stored and forwarded as parsed, so **unknown fields on a tool object are kept** (the cast at H:44 does not copy).
Unknown fields on the `tools` *message* itself are dropped (only `msg.tools` is read, H:229-232). See §9.

**`tools`, hub → relay** (H:212, H:261; R:88-90)
```json
{ "type": "tools", "tools": null }
```
`tools` is the panel's list or `null` when no panel is connected. The hub sends it to a relay right after `ready` (current value,
possibly `null`: H:212), to all relays whenever the list changes (H:259-263), and with `null` when the panel disconnects (H:204-206).
The relay stores it as-is if it validates, or `null` otherwise (R:89: an invalid non-null list becomes `null`).

**MCP side** (S:38-55): while `bridge.tools` is `null` the MCP server lists the full built-in fallback list (`tools.json`, I:28); once a
panel list arrives it lists that, and sends `notifications/tools/list_changed` when the list differs from the one last listed (S:42-50).
`parameters` becomes the MCP `inputSchema` with `type: "object"` forced (S:19-21).

## 5. Calls, results, errors, progress

### 5.1 Client name and `clientLabel()`

The MCP client's name is `server.getClientVersion()?.name` from the MCP `initialize` handshake (S:53), a free string such as
`claude-code`, `codex-mcp-client`, or `undefined` before initialization. It is sent as the `client` field of a call, unchanged.

`clientLabel(name)` (P:117-122) turns it into display text; the extension uses it for cards, the bridge does not:

| `name` | label |
|---|---|
| empty / undefined | `MCP` |
| matches `/claude/i` | `Claude Code` |
| matches `/codex/i` | `Codex` |
| anything else | the name itself |

The first matching rule wins (a name containing both "claude" and "codex" is `Claude Code`).
**0.1.3:** this string and this function stay exactly as they are. Session and label information is carried in the new separate meta
fields `session_id` and `client_label` (§9), never by changing `client`.

### 5.2 `call`

**Relay → hub** (R:127)
```json
{ "type": "call", "id": "1", "name": "click", "args": { "ref": 7 }, "client": "codex-mcp-client" }
```
| Field | Type | Notes |
|---|---|---|
| `id` | string | The relay's own id, a counter as a string (R:116). The hub ignores a message whose `id` is not a string (H:241). |
| `name` | string | Required, else the call is ignored with no answer (H:243). |
| `args` | object | Not an object / an array / missing → `{}` (H:247). |
| `client` | string | Optional; a non-string is replaced by `undefined` (H:248). |

**Hub → panel** (H:248 for a relay's call; H:149 for the hub's own client)
```json
{ "type": "call", "id": "5", "name": "click", "args": { "ref": 7 }, "client": "codex-mcp-client", "session": "3fa9c01b22de" }
```
| Field | Type | Notes |
|---|---|---|
| `id` | string | **Hub-made**: `String(++seq)` over *all* calls of this hub (H:245, H:136). The relay's id is kept only in the hub's pending table and is never shown to the panel. |
| `session` | string | **Hub-made**, 12 hex chars (`randomHex(6)`): one per relay connection (H:211), and one for the hub's own client (H:78). The panel keeps a current tab and last snapshot per session. A `session` sent by a relay is never passed on (§9). |

If the hub has no panel, a relay's call is answered at once with `{ "type": "result", "id": <relay id>, "text": NOT_CONNECTED, "error": true }` (H:244)
and nothing is sent to a panel. The hub's own client gets the same result (H:134).

The panel runs calls **one after another** (a queue, L:133-150), so a second call waits for the first.

### 5.3 `result`

**Panel → hub** (L:148) and **hub → relay** (H:246)
```json
{ "type": "result", "id": "5", "text": "clicked 7", "images": ["data:image/png;base64,iVBOR…"], "error": true, "declined": true }
```
| Field | Type | Notes |
|---|---|---|
| `id` | string | Panel → hub: the hub's id. Hub → relay: **rewritten** to the relay's id. A result whose `id` is not a string, or matches no pending call, is dropped (H:232-234). |
| `text` | string | Non-string → `""` (`toResult`, H:36-39). |
| `images` | string[] | `data:` URLs; non-strings filtered out; an empty list is dropped (H:37-38). |
| `error` | boolean | Only `true` counts; sent as `true` or absent. |
| `declined` | boolean | The user said no in the panel; nothing was done. Only `true` counts. |

The MCP result is one text block (plus a note telling the model not to retry if `declined`, S:17, S:24) and one image block per
`data:<mime>;base64,<data>` URL (S:25-28); `isError` is true when `error` is set (S:29).

### 5.4 `cancel`

**Relay → hub** (R:119) and **hub → panel** (H:139, H:253)
```json
{ "type": "cancel", "id": "1" }
```
Triggered by the MCP client aborting the request (the `AbortSignal`, R:117-122, H:136-141).
- Relay: if the call is still pending it removes it, sends `cancel`, and resolves the client's call locally with `{ text: "Cancelled.", error: true }` (R:118-121).
- Hub, on a relay's `cancel` (H:249-256): for the pending call(s) of that relay with that relay id it removes them, sends `cancel` with the **hub** id to the panel, and sends the relay `{ "type": "result", "id": <relay id>, "text": "Cancelled.", "error": true }`.
- Hub, own client cancel (H:136-141): same, resolved locally.
- Panel: aborts the running call for that id (L:115-116). A call cancelled while still queued returns `{ text: "Cancelled.", error: true }` (L:139). The panel's own late `result` for a cancelled id finds no pending entry at the hub and is dropped.
- **Observed behavior:** if the call is already finished, `cancel` finds nothing and is silently ignored; a `cancel` for an unknown id gets no answer.

### 5.5 `session-end`

**Hub → panel** (H:223)
```json
{ "type": "session-end", "session": "3fa9c01b22de" }
```
Sent when a session ended for good: a relay said `bye` before closing, the hub itself is closing cleanly (for its own session),
or a relay's socket closed while the panel did not announce `session-proof` (an older panel: every close is an end, as before).
The panel ends that session's lane at once (§5.9).

### 5.9 Session identity across a relay change (0.1.3, workspaces §3.4)

Each MCP process makes one ECDSA P-256 key pair at start; the private key stays in memory and is never written or logged.
A panel that understands this says so in its `auth`: `"caps": ["session-proof"]`. Older hubs ignore the field; older panels
do not send it and get none of the messages below (only `session-end`, as before).

| Message | Direction | Fields | Meaning |
|---|---|---|---|
| `auth.caps` | panel → hub | `caps: ["session-proof"]` | The panel checks session proofs. |
| `register` | relay → hub | `key` | The relay process's public key, raw uncompressed point, hex (`04` + 128 hex). Sent once, right after `ready`; a second one is ignored. |
| `register` | hub → panel | `session`, `key` | A session's key: each relay's when it registers (and again for every relay when a panel attaches), and the hub's own. |
| `challenge` | panel → hub | `session`, `nonce` | A one-time challenge (16 random bytes, hex) for that session. |
| `challenge` | hub → relay | `session`, `nonce` | The challenge, with the relay's current session id. The hub's own session is signed by the hub itself. |
| `answer` | relay → hub | `nonce`, `signature` | ECDSA-SHA-256 over `palinurus-session/1\n<nonce>\n<session>`, IEEE P1363 `r‖s`, hex (128). |
| `answer` | hub → panel | `session`, `nonce`, `signature` | The answer, with the hub-owned `session` of the relay that sent it. |
| `bye` | relay → hub | — | The relay is closing on purpose (its MCP client exited): its close is an end, not a drop. |
| `session-drop` | hub → panel | `session` | The session's connection went without `bye` (killed, frozen, network): the panel keeps its lane for the grace time. |
| `session-end` | hub → panel | `session` | §5.5. |

The panel accepts a proof once: the challenge must be the session's latest, unexpired (30 s) and unused (any answer uses it), and
the signature must verify with the key registered for that session, over that session id. A session that proves a key some live
lane was proven with (dropped and in its grace time, or on an older connection) gets that lane back; any other session gets a new lane.
Old approvals and unanswered operations are not carried over. A relay that never registers (an older bridge) always gets a new lane.
The proof only protects against other MCP processes: the hub is trusted with the session ids it names, as before.

### 5.6 Progress

**Observed behavior:** there is **no progress message** on the Hub/Relay wire. The `Route.call` API returns one `CallResult` and nothing
else (H:9), and `server.ts` does not forward MCP `notifications/progress` (S:51-55). The 0.1.3 design wants the Go MCP process to send
`notifications/progress` to its CLI while it waits for a human (design 3.1); that is local to the MCP process, not a wire message.
**Open question:** whether 0.1.3 needs a wire-level progress message (hub → relay) is undecided; today a relay's call has no timeout and
no heartbeat besides the WebSocket ping.

### 5.7 Timeouts

| Value | Where | Meaning |
|---|---|---|
| 5000 ms | H:16, H:167 | Hub handshake deadline per socket (4004 on expiry) |
| 4000 ms | R:14, R:47 | Relay join deadline (`not-bridge` on expiry); also the WebSocket `handshakeTimeout` |
| 15000 ms | H:17, H:110 | Hub ping interval; a socket that missed the previous pong is terminated |
| 8000 ms | B:66 | `Bridge.call` waits this long for `tools` to be non-null (panel (re)connecting, relay taking over) before answering `NOT_CONNECTED`; polled every 150 ms. `waitMs` option |
| 100–200 ms | B:138, B:14 | Retry after a `refused` join |
| 150–300 ms | B:129 | Delay before a relay that lost its hub tries to become hub (`jitter(150)` = 150 + random(0..150)) |
| 3000 ms | B:138 | Retry after a non-`refused` join failure |
| 5000 ms | B:115 | Retry after a listen error other than `EADDRINUSE` |
| 2000/5000/10000/15000 ms | L:37 | Panel reconnect delays (see §3) |

There is no per-call timeout on the hub or relay (a call waits until the panel answers, the panel leaves, or the client cancels).
The panel's own limits (e.g. waiting for the user's approval) live in the extension.

### 5.8 Error text

These strings are what MCP clients show; Go should use the same wording where a model reads it.
- `NOT_CONNECTED` (H:19): "Palinurus is not connected: open the Palinurus side panel in Chrome and turn on Settings → MCP connection (Claude Code · Codex), with the same token and port as this MCP server. Then call the tool again."
- `PANEL_LEFT` (H:21), sent to every pending call when the panel disconnects mid-call: "The Palinurus side panel disconnected during this call; the action may or may not have happened. Call get_page to see the current state."
- `HUB_LEFT` (R:15), sent to a relay's pending calls when the hub socket closes, and to a call made on a relay with no socket (R:114): "The bridge this client went through stopped (its MCP client exited); the action may or may not have happened. Call the tool again in a moment."
- `NO_TOKEN` (B:16).
All are `{ text, error: true }`.

## 6. Disconnects

| Event | Hub does | Peer does |
|---|---|---|
| Panel socket closes (H:197-208) | If it is the current panel: clears it, answers **every** pending call (hub's own and relays') with `PANEL_LEFT`, sets tools to `null` (relays get `{type:"tools",tools:null}`) | Panel (L:121-130): aborts running calls, reports disconnect, reconnects after the retry delay |
| Relay socket closes (H:213-224) | Removes it; for each of its pending calls removes the entry and sends `cancel` to the panel; sends `session-end` for its session if it said `bye` (or the panel is older), else `session-drop` (§5.9) | — |
| Hub socket closes (R:60-65) | — | Relay: tools → `null`, every pending call gets `HUB_LEFT`, then close listeners fire (§7) |
| Hub `close()` (H:153-158) | `terminate()`s every relay socket, closes the listener, sends `session-end` for its own session to the panel and closes the panel's socket | all of the above happen on the peers |

**Observed behavior:** the hub's own pending calls survive a relay leaving; a relay's pending calls are *removed* without a result
(its socket is gone). A panel socket that is replaced is not possible (a second panel gets 4002), so "panel reconnects" always means the old socket closed first.
**Open question:** a panel that dies without a close (killed Chrome) is only noticed by the ping (up to 30 s); until then a second panel gets 4002.

## 7. Hub succession (hub exits, a relay takes over)

When the hub process ends (its MCP client exits: `stop()`→`bridge.close()`→`hub.close()`, I:35-47, B:72-77), the port is freed at once and
every socket is terminated.

1. Each relay's socket closes → pending calls get `HUB_LEFT`, `tools` becomes `null` (R:60-65).
2. The relay's bridge logs "the hub went away; taking over", drops the route, and schedules `establish()` after `150 + random(0..150)` ms (B:125-130).
3. `establish()` (§2): the first to `listen` successfully is the new hub; the rest get `EADDRINUSE` and join it as relays. A relay that tries to join a hub that is not listening *yet* gets `refused` and retries after `100 + random(0..100)` ms (B:138); a relay that joins a process that is not (yet) a ready hub gets a plain close and also `refused`.
4. The panel (L:121-130) sees its socket close, shows `waiting`, and reconnects after 2 s (L:37) to the same port; it lands on the new hub and sends its `tools`.
5. Calls made while there is no route/tools wait up to 8 s for tools to appear (B:63-70, B:66); after that they get `NOT_CONNECTED` or the current `problem`.

**Races:**
- Two relays call `listen` at nearly the same time: the OS lets one succeed; the other gets `EADDRINUSE`, joins the winner. Covered by scenario C19.
- A relay can join the new hub before the panel did: it receives `tools: null`, later the list (§4).
- A call that was in flight when the old hub died is **not** retried; the client gets `HUB_LEFT` ("may or may not have happened").
- **Observed behavior:** while the new hub is not up, a *different* program could take the port; the relay would then report "not a Palinurus bridge" (R:47-51) and retry every 3 s.
- **Open question:** a relay does not become a hub if it was closed by the hub *without* the hub going away (e.g. the hub terminated it for a missed pong): it would go through the same path and join the same hub again, because `listen` fails with `EADDRINUSE`. Fine, but it also drops that client's calls with `HUB_LEFT`.

## 8. Not in the wire protocol

`notifications/progress`, MCP `initialize`, tool descriptions and the instruction text (`INSTRUCTIONS`, S:6) belong to the MCP side. Nothing in Hub/Relay
messages is MCP-specific except the tool list (JSON Schema) and `client` (the MCP client's name).

## 9. Unknown fields, and what 0.1.3 adds

**Rule (0.1.3):** a hub must pass on fields it does not know. It must not drop them, and it must not invent them. The fields a hub **owns**
(sets itself, never copied from a peer) are exactly: `type`, `id`, `session`. Everything else on a `call` (relay → panel) and on a `result`
(panel → relay) is passed through unchanged, including nested values.

**New meta fields (0.1.3).** A relay may add these to a `call`; the hub passes them to the panel unchanged:

| Field | Type | Meaning |
|---|---|---|
| `session_id` | string | The helper's session id (`PALINURUS_SESSION_ID`), so the panel can show "Claude Code · Move" |
| `client_label` | string | A display label chosen by the sender |

They are separate from `client` (the MCP client name) and `session` (hub-made, per relay connection). `client` and `clientLabel()`
keep their meaning. A new `request_id` (design 3.1) travels the same way, on a `call` and on its `result`.

### Where the Node implementation drops unknown fields

After the change in this repository (commit "Hub passes unknown fields of relay calls and panel results through"), and still:

| # | Where | What is dropped | Status |
|---|---|---|---|
| 1 | `H:248` (relay `call` → panel) | was: everything but `id,name,args,client`. | **Fixed**: other fields are copied (`extras()`, H:48-53). `type`, `id`, `session` are the hub's. |
| 2 | `H:232-238` + `H:246` (panel `result` → relay) | was: everything but `text,images,error,declined`. | **Fixed**: `deliver(r, raw)` copies the panel's other fields. For the hub's own client there is nobody to forward to. |
| 3 | `R:91-94`, `toResult` H:36-39 | A relay turns the hub's `result` into a `CallResult`; unknown fields are lost before they reach the MCP side. | Not changed: they have no place in an MCP tool result. A Go relay that needs `request_id` on results must keep them; the Node relay does not. |
| 4 | `R:127` (`Relay.call`) | The Node relay has no way to **send** `session_id`, `client_label`, or other extras: its API is `call(name, args, client, signal)` (R:111). | Not changed (Node has no value to send). **Open question** whether Node should read them from env. |
| 5 | `H:229-232` (`tools` from the panel) | Unknown fields on the `tools` *message* (not on tools) are dropped; tool objects are kept. | Not changed. |
| 6 | `H:212`, `H:261`, `R:88-90` (`tools` to a relay) | Same: only `tools` is sent; and the relay turns an invalid list into `null`. | Not changed. |
| 7 | `H:251-256` (`cancel`) | The hub rebuilds `cancel` as `{type, id}`. | Not changed (nothing else meaningful). |
| 8 | `L:114` (extension: panel reading `call`) | The panel copies only `id,name,args,client,session` into `BridgeCall`; `session_id`, `client_label`, `request_id` are not read yet. | Extension change, out of scope here (`src/` is not touched by this task). |
| 9 | `H:131-149` (the hub's own client) | `Hub.call(name, args, client, signal)` has no extras; the hub's own `call` message is built from those only. | Not changed. A Go hub must add `session_id`/`client_label` to its own client's calls itself. |

## 10. Conformance scenarios

The Node tests are in `mcp-bridge/test/conformance.test.ts`; ids match. Run the same list against a Go hub (with a raw peer for panel and relay)
and a Go relay (against a raw hub or the Node hub). "Peer" = a raw WebSocket client that does the handshake by hand. Unless said, the panel has sent
`tools` and the relay is ready.

| Id | Input | Expected |
|---|---|---|
| C1 | Connect. | First frame is `hello` with `v:1` and a 16–128 hex `nonce`. |
| C2 | Correct `auth` as `relay` (then, separately, as `panel`). | `ready` with a valid hub proof. A relay then receives `{type:"tools",tools:null}` (no panel yet). |
| C3 | `auth` with a proof made from another token, as each role. | Close 4001; no `ready`. |
| C4 | First frame is a `call`; or `auth` with role `admin`; or with a non-hex nonce. | Close 4004. |
| C5 | Panel A ready, then panel B authenticates correctly. | B closed with 4002; A stays open. |
| C6 | Upgrade request with `Origin: http://evil.test`. | HTTP 403, no WebSocket. |
| C7 | A fake hub sends `hello` with `v:2` to a relay. | The relay gives up (Node: `JoinError('version')`); it does not authenticate. |
| C8 | Panel sends `tools` whose tool objects carry an extra field `x_future`; later the panel closes. | A relay receives the list with `x_future` intact, then `{type:"tools",tools:null}` after the panel leaves. |
| C9 | Panel sends `{type:"tools",tools:[{name:1}]}`. | Close 4004. |
| C10 | Relay sends `call {id:"r-1",name,args,client}`; panel answers `result` with `text`, `images`, `error`, `declined`. | Panel gets `call` with a hub id ≠ `"r-1"`, same `name/args/client`, and a 12-hex `session`. Relay gets `result` with `id:"r-1"` and all four result fields. |
| C11 | Relay `call` with extra fields `session_id`, `client_label`, `request_id`, `future:{n:1}`; panel `result` with `request_id` and `future:[1,2]`. | Panel's `call` contains all four extras unchanged and `client` unchanged. Relay's `result` contains `request_id` and `future` unchanged, `id` is the relay's. |
| C12 | Relay `call` with `session:"forged"`. | Panel's `call.session` is the hub's value, not `"forged"`; two calls from the same relay share one session; their hub ids differ. |
| C13 | Two relays each call; the panel answers the second. | Different `session` values; only the second relay gets a `result`. |
| C14 | Relay `call` while no panel is connected. | Immediate `result {id, text: NOT_CONNECTED, error:true}`; nothing sent to a panel. |
| C15 | Relay `call`, then `cancel` with the same id. | Panel gets `cancel` with the **hub** id of that call; relay gets `result {text:"Cancelled.",error:true}`. |
| C16 | Relay call pending; the panel closes. | Relay gets `result` with `error:true` and text mentioning "side panel disconnected during this call"; then `tools:null`. |
| C17 | Relay call pending; the relay closes. | Panel gets `cancel` (hub id) and then `session-end` with that call's `session` (a panel without `session-proof`; one with it gets `session-drop` unless the relay said `bye`). |
| C18 | Hub H1 with relay R1 and a panel; H1 exits. Panel reconnects. | R1 becomes hub; the panel can authenticate to it and a call on R1's own client reaches the panel and returns. |
| C19 | Hub with three relays; the hub exits. | Exactly one relay becomes the hub within 10 s; the other two are relays of it. |
| C20 | Relay call pending; the hub exits. | The call resolves with `error:true` and the `HUB_LEFT` text. |

Cross-implementation matrix (design chapter 8): run the table with {Node hub, Go hub} × {Node relay, Go relay}, and with the panel as raw peer.
For hub-succession scenarios run each combination with the hub killed (C18–C20): Node hub + Go relay, Go hub + Node relay.

### Running the two implementations

Run `npm ci` at the repository root with Node ≥22.18. `npm run test:bridge` runs the Node suite.
From `helper/`, `go test -race ./...` also runs `TestBridgeInterop` (`scripts/interop.mjs`).
Use `go test -race -count=1 -v -run TestBridgeInterop .` to force a fresh matrix run after Node changes.
The mixed suite skips in short mode or when Node or the workspace dependencies are absent.

| Scenarios | Peers exercised in each direction |
|---|---|
| C1–C6, C8–C17 | Each real hub with raw panel and relay sockets, including both halves of C11 |
| C7 | Each real relay facing a fake v2 hub |
| C8, C10–C13, C15–C17 | Both mixed stdio pairs with a fake panel. C11 metadata is checked for Go senders, since Node's relay API has no extras |
| C18 | Close hub stdin, reconnect the panel to the sole surviving relay and complete a call |
| C19–C20 | Kill the hub mid-call, verify the error and one winner among three relays, reconnect the panel and call through all three |

The Go server uses the panel catalog in arrival order. To refresh its embedded offline copy after changing
`mcp-bridge/src/tools.json`, run `go generate ./mcpserver` in `helper/`. Only sessions with
`PALINURUS_CTL` add `wait_user`. The session control socket uses one JSON object per line.
The first frame is `hello` with `secret`, `version` and `role`. Browser events carry `request_id` and `tool`.
