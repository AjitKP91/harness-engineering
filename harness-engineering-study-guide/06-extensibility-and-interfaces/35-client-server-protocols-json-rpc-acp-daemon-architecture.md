> **Module 6: Extensibility & Interfaces** | Prerequisites: Chapters 19 & 34 | Reading Time: ~14 min
>
> [← 34. TUI / CLI Event Rendering](./34-tui-cli-event-rendering.md) | [Table of Contents](../README.md) | [36. Checkpointing, Snapshots & Rollback →](../07-reliability-and-evaluation/36-checkpointing-snapshots-and-rollback.md)

# 35. Client-Server Protocols (JSON-RPC, ACP, Daemon Architecture)

Chapter 34 decoupled the engine from the terminal *inside one process*. To support native IDE integrations (VS Code, Zed, JetBrains, Neovim), multi-client sessions (CLI + web/desktop watching the same refactor), and surviving SSH/Wi-Fi disconnects, split the **Agent Core (server/daemon)** and **UI (client)** into separate processes speaking a structured wire protocol.

---

## 1. The Simple Idea: A Restaurant Kitchen vs. Its Ordering Channels

A restaurant builds **one kitchen** (chefs, ovens, food-safety rules) served by many ordering channels (waiter, counter, mobile app, kiosk). Every channel sends standardized tickets, and if your phone dies mid-order, the kitchen keeps cooking and shows live status when you reopen the app.

In a client-server harness, the **Agent Server / Daemon** owns the LLM loop, history, cache, sandbox, MCP servers, and credentials, while **thin UI clients** send prompts/approvals and render updates. Keeping everything fused in one CLI breaks via **`SIGHUP` crashes** on terminal/SSH close, the **$M \times N$ editor plugin trap** (pre-LSP), and **zero multi-client visibility**.

---

## 2. Why This Matters in a Real Agent Harness

- **Write Once, Run Everywhere:** Policies, sandboxing, compaction, and MCP live in one audited server binary shared by CLI, IDE, desktop, and SDKs.
- **Crash Isolation & Continuity:** Frozen UIs restart, reconnect, and replay missed events without corrupting in-flight tool execution.
- **Richer IDE Integration:** Protocols like **ACP** let agents read **unsaved editor buffers**, trigger native diff reviewers, and reuse IDE terminals.
- **Security Boundaries:** Separating untrusted presentation layers from the privileged engine enforces strict auth, origin checks, and human approvals.

---

## 3. The Big Picture

Two dominant topologies share one transport-agnostic core: **Editor-Spawned Subprocess** (1:1 over `stdio`) and **Persistent Local Daemon** (1:many over Unix socket or localhost HTTP/WS):

```mermaid
flowchart LR
    subgraph Clients["Thin UI Clients (Presentation Only)"]
        TUI["Terminal TUI (Ink / Ratatui / OpenTUI)"]
        IDE["Code Editor / IDE (Zed, JetBrains, VS Code)"]
        WEB["Web / Desktop App (Browser / Tauri)"]
    end

    subgraph Wire["Structured Wire Protocols"]
        STDIO["JSON-RPC 2.0 over stdio (ACP / Codex App Server)"]
        IPC["Unix Domain Socket or Authenticated Local HTTP + SSE / WS"]
    end

    subgraph Core["Agent Core Engine / Daemon (Stateful Brain)"]
        SESS["Session Manager + Event Log (Monotonic seq IDs)"]
        LOOP["Agent Loop + Compaction + Approval Gate"]
        TOOLS["Sandbox, File Tools & MCP Clients"]
    end

    IDE <--> STDIO
    TUI <--> IPC
    WEB <--> IPC
    STDIO <--> SESS
    IPC <--> SESS
    SESS <--> LOOP
    LOOP <--> TOOLS
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Monolith vs. Subprocess vs. Persistent Daemon

| Architecture | Lifecycle Owner | Best For | Trade-Off |
| :--- | :--- | :--- | :--- |
| **In-Process Monolith** | Same CLI process | Quick prototypes, one-shot CI (`agent -p`) | Zero IPC overhead, but UI crash = agent death. |
| **Client-Spawned Subprocess** *(LSP/ACP)* | IDE spawns binary over `stdin`/`stdout` | Editor panels, zero daemon ops | Editor close → `stdin` EOF → clean exit; 1:1 per window. |
| **Persistent Local Daemon** | Background process on UDS or `127.0.0.1` | Multi-client UIs, SSH resilience, warm MCPs | Needs discovery, idle TTL, cursors, and local socket auth. |

Keep the engine handler **transport-agnostic** so the exact same JSON-RPC router runs over `stdio`, Unix sockets, or WebSockets.

### 4.2 JSON-RPC 2.0 & Local Transports

Standard across MCP (Ch. 19), LSP (Ch. 16), ACP, and Codex App Server, **JSON-RPC 2.0** defines three shapes (**bidirectionally**, so either side can send Requests):
- **Request** (`id`, `method`, `params`) → expects matching **Response** (`id` + `result` OR `error` with standard codes `-32601` Method Not Found, `-32602` Invalid Params, or custom `-32001`).
- **Notification** (`method`, `params`, **no `id`**) → one-way stream update (`session/update`), never replied to.

**Framing on byte streams:** **NDJSON** (one `\n`-terminated UTF-8 JSON line, no raw embedded newlines; used by ACP, MCP `stdio`, Codex App Server) vs. **`Content-Length: N\r\n\r\n`** headers (used by LSP).

| Transport | Bidirectional? | Survives UI Crash? | Security Model | Typical Use Case |
| :--- | :---: | :---: | :--- | :--- |
| **`stdio` pipes** | Yes | No | Process-private (parent ↔ child) | Editor-spawned ACP agents, local MCP, SDK wrappers |
| **Unix Domain Socket** *(Named Pipe on Win)* | Yes | Yes | File perms (`chmod 0600`) + OS peer UID check | Local CLI ↔ daemon with zero TCP exposure |
| **HTTP REST + SSE** | Asymmetric *(POST + SSE)* | Yes | Bearer token + `Host`/`Origin` validation | Web UIs, desktop apps (e.g., OpenCode) |
| **WebSocket** | Yes | Yes | Bearer token + strict `Origin` check | Remote/cloud agents, full-duplex browser IDEs |

### 4.3 Agent Client Protocol (ACP): Standardizing IDE-to-Agent Communication

Pioneered by Zed and co-developed with JetBrains (2025), **ACP** solves the Editor ↔ Agent $M \times N$ problem right alongside MCP's Agent ↔ Tools boundary:

```mermaid
flowchart LR
    IDE["Code Editor / IDE\n(Zed, JetBrains, Vim)"]
    Harness["Coding Agent Harness\n(Claude, Codex, Gemini)"]
    Tools["Tools / DBs / APIs\n(GitHub, Postgres)"]
    IDE <-->|"ACP (Editor ↔ Agent)"| Harness
    Harness <-->|"MCP (Agent ↔ Tools)"| Tools
```

ACP runs bidirectional JSON-RPC 2.0 over NDJSON `stdio` (with remote HTTP options) in four phases:
1. **`initialize` Handshake:** Editor advertises `protocolVersion: 1` and `clientCapabilities` (`fs.readTextFile`, `fs.writeTextFile`, `terminal`); Agent replies with `agentCapabilities` (`loadSession`, `promptCapabilities.image`/`embeddedContext`) and `authMethods`.
2. **Session Setup (`session/new` / `session/load`):** Editor passes `cwd` and editor-configured `mcpServers`, receiving `sessionId`.
3. **Turn & Live Updates (`session/prompt` + `session/update`):** Agent streams native widgets (`agent_message_chunk`, plans, `tool_call_update` containing structured `{"type":"diff","path":...,"oldText":...,"newText":...}`) without terminal scraping.
4. **Cooperative Callbacks & Cancellation:** Agent calls **`fs/read_text_file`** on the Editor to read *unsaved* buffers, **`terminal/create`** to use the IDE terminal, and **`session/request_permission`** (`allow_once`/`reject_once`) to trigger native IDE dialogs. Clicking **Stop** sends **`session/cancel`**, aborting work and resolving `session/prompt` with `stopReason: "cancelled"`.

```json
// Agent -> Editor bidirectional permission request & reply
{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"sessionId":"s_1","toolCall":{"toolCallId":"tc_8","title":"Run pytest","kind":"execute"},"options":[{"optionId":"allow_once","kind":"allow_once"},{"optionId":"reject_once","kind":"reject_once"}]}}
{"jsonrpc":"2.0","id":99,"result":{"outcome":{"outcome":"selected","optionId":"allow_once"}}}
```

### 4.4 Reconnecting Clients, Multi-Client Sessions & Surviving UI Crashes

1. **Monotonic Event Cursors (`seq`):** Daemon stamps every event `1, 2, 3...` in a ring buffer backed by disk JSONL. Reconnecting clients pass `?after_seq=45` (or SSE `Last-Event-ID: 45`) to replay `46..N` in exact order before switching to live tailing; if the cursor fell off the buffer, the daemon sends a full `session_snapshot`.
2. **Multi-Client Sync & Single-Winner Approvals:** Fan out reads to all attached clients; serialize writes (queue as steering Ch. 01 or return `turn_in_progress`); resolve `approval_requested (approvalId)` atomically on the first click and broadcast `approval_resolved` so other clients dismiss their dialog immediately.
3. **Liveness & Cleanup:** `stdio` servers exit cleanly on `stdin` EOF (preventing zombies on IDE `SIGKILL`); daemons use 15s `ping`/`pong` heartbeats plus an optional 30-min idle TTL.

### 4.5 Protocol Versioning, Capability Negotiation & Local Socket Security

Negotiate a coarse `protocolVersion` at `initialize`, gate optional features strictly via capability flags, and enforce **additive evolution** (clients ignore unknown JSON fields and unknown `session/update` types).

**Localhost is NOT safe without authentication!** Any webpage open in Chrome/Safari can exploit an unauthenticated `127.0.0.1` daemon via **Cross-Site WebSocket Hijacking (CSWSH)** (browsers skip Same-Origin Policy on WebSocket opens!) or **DNS Rebinding** flipping a malicious domain to `127.0.0.1`. Apply defense in depth:

| Defense | Mechanism | Stops |
| :--- | :--- | :--- |
| **Unix Domain Sockets (`0600`)** | Bind `/run/user/$UID/agent.sock` mode `0600`; browsers cannot open UDS. | All browser CSWSH/DNS-rebinding & other local users. |
| **Per-Launch Random Bearer Token** | 256-bit random token saved in a `0600` file; required via `Authorization: Bearer`. | Unauthorized local processes, CSRF, cross-origin scripts. |
| **Strict `Host` & `Origin` Checks** | Reject any `Host` other than `127.0.0.1:<port>`/`localhost:<port>` and unexpected `Origin` (`403`). | DNS rebinding & CSWSH. |
| **Peer Credential Verification** | Kernel `SO_PEERCRED` (Linux) / `LOCAL_PEERCRED` (macOS) UID match. | Cross-account local escalation. |
| **Never Bind `0.0.0.0` by Default** | Loopback only unless user opts into TLS + strong auth. | Exposing shell execution over public Wi-Fi. |

### 4.6 Event-Driven Triggers & Input Normalization (The Perception Layer)

Production harnesses also wake up automatically from non-interactive triggers: **Repo/CI webhooks** (PR opened, `@bot fix lint`, red nightly build), **Chat & Incident events** (Slack mentions, PagerDuty alerts, Jira/Linear tickets), and **Scheduled triggers** (cron dependency audits, flaky-test triage).

Pass every external event through a deterministic **Perception / Input-Normalization Layer** before it reaches the LLM:
1. **Authenticate & Deduplicate:** Verify cryptographic webhook signatures (HMAC-SHA256) and deduplicate on `delivery_id`/`event_id` so retries never spawn colliding agents on the same branch.
2. **Parse & Normalize Multimodal Payloads:** Convert webhooks, stack traces, screenshots, PDFs, or diffs into a uniform `NormalizedInput` envelope (offloading huge payloads to artifacts, Ch. 11) with structured metadata (repo, branch, sender).
3. **Classify, Route & Tag Trust:** Deterministically route to triage vs. full sandbox (and ignore bot-authored comments to stop infinite bot-to-bot loops!), stamping external triggers with an **untrusted source tag** so Ch. 23–24 policies tighten approvals and egress automatically.

---

## 5. How Real Harnesses Do It

- **ACP (Zed, JetBrains, Neovim & Adapters):** Standard JSON-RPC 2.0 over NDJSON `stdio` (`initialize`, `session/new|load|prompt|update|cancel`, `session/request_permission`, `fs/read_text_file|write_text_file`, `terminal/create`), with adapters across Claude Code, Gemini CLI, Codex, and OpenCode.
- **OpenAI Codex App Server (`codex app-server`):** Wraps `codex-core` in versioned JSON-RPC 2.0 (`stdio`/WebSocket) with `initialize`/`initialized`, durable SQLite `thread/start|resume` and `turn/start`, item delta streaming, and server-to-client approvals/elicitations powering VS Code, desktop, and SDKs.
- **OpenCode Client-Server Daemon:** Local HTTP REST + SSE server shared simultaneously by OpenTUI, web, desktop, and IDE clients.
- **Claude Code Bridges:** Bidirectional NDJSON over `stdio` (`--input-format stream-json --output-format stream-json`) enabling IDE plugins, orchestrators, and ACP adapters without screen scraping.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **`stdout` pollution over `stdio`** | One stray `print()` crashes the IDE's JSON-RPC parser. | Reserve `stdout` exclusively for JSON-RPC frames; log 100% to `stderr` or disk. |
| **Bidirectional RPC deadlock** | Client blocks on `session/prompt` while Agent blocks on `session/request_permission`. | Run an async read dispatcher on both sides tracking in-flight IDs in `dict[int, asyncio.Future]` and spawning turn handlers as tasks. |
| **Unauthenticated `localhost` WS/HTTP** | A malicious browser tab runs `ws://127.0.0.1:8787` and executes shell commands. | Prefer `0600` UDS; for HTTP/WS enforce random bearer token + strict `Host`/`Origin` checks. |
| **Zombie processes on IDE crash** | Reloaded/killed IDE leaves orphaned agent + MCP servers eating GBs of RAM. | Exit cleanly on `stdin` EOF and kill child process groups on shutdown (Ch. 17). |
| **Non-idempotent reconnects** | Retrying after Wi-Fi drop executes an edit or approval twice. | Attach client-generated `requestId`/`approvalId` idempotency keys + monotonic `seq` cursors. |

---

## 7. Build It Yourself: Mini-Lab

This stdlib-only Python `asyncio` **ACP-Style Bidirectional JSON-RPC 2.0 Server** runs over NDJSON `stdio` with `stderr`-only logging, monotonic `seq` replay, capability negotiation, clean `stdin` EOF exit, and **non-deadlocking** server-to-client permission callbacks (`asyncio.create_task` keeps the reader loop open while a turn awaits `session/request_permission`).

```python
import asyncio
import json
import sys
from typing import Any


class MiniAcpServer:
    """Bidirectional NDJSON JSON-RPC 2.0 agent server over stdio."""

    def __init__(self) -> None:
        self._next_req_id = 1
        self._pending_replies: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self.client_caps: dict[str, Any] = {}
        self.event_log: list[dict[str, Any]] = []
        self._seq = 0

    def _send(self, msg: dict[str, Any]) -> None:
        """Write strictly one NDJSON frame to stdout; NEVER print logs here."""
        sys.stdout.write(json.dumps(msg) + "\n")
        sys.stdout.flush()

    def _log(self, text: str) -> None:
        sys.stderr.write(f"[agent-server] {text}\n")
        sys.stderr.flush()

    def emit_update(self, session_id: str, update: dict[str, Any]) -> None:
        self._seq += 1
        params = {"sessionId": session_id, "seq": self._seq, "update": update}
        self.event_log.append({"seq": self._seq, "method": "session/update", "params": params})
        self._send({"jsonrpc": "2.0", "method": "session/update", "params": params})

    async def call_client(self, method: str, params: dict[str, Any]) -> Any:
        """Agent -> Client RPC without blocking the stdin read loop."""
        req_id = self._next_req_id
        self._next_req_id += 1
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending_replies[req_id] = fut
        self._send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        reply = await fut
        if "error" in reply:
            raise RuntimeError(reply["error"]["message"])
        return reply.get("result")

    async def handle_line(self, raw_line: str) -> None:
        try:
            msg = json.loads(raw_line)
        except json.JSONDecodeError:
            self._send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
            return

        # 1. Response to an outgoing Agent -> Client request (e.g., permission reply)
        if "method" not in msg and "id" in msg:
            fut = self._pending_replies.pop(int(msg["id"]), None)
            if fut and not fut.done():
                fut.set_result(msg)
            return

        method, req_id, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
        if method == "initialize":
            version = min(int(params.get("protocolVersion", 1)), 1)
            self.client_caps = params.get("clientCapabilities") or {}
            self._log(f"Initialized with protocol v{version}")
            self._send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": version, "agentCapabilities": {"loadSession": True}}})
        elif method == "session/replay":
            after_seq = int(params.get("afterSeq", 0))
            missed = [e for e in self.event_log if e["seq"] > after_seq]
            self._send({"jsonrpc": "2.0", "id": req_id, "result": {"events": missed, "latestSeq": self._seq}})
        elif method == "session/prompt":
            # Spawn concurrently so the stdin reader stays open to receive permission replies!
            asyncio.create_task(self._run_prompt_turn(req_id, str(params.get("sessionId", "s_1"))))
        elif req_id is not None:
            self._send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}})

    async def _run_prompt_turn(self, req_id: Any, session_id: str) -> None:
        self.emit_update(session_id, {"sessionUpdate": "agent_message_chunk", "text": "Planning edit..."})
        decision = await self.call_client("session/request_permission", {
            "sessionId": session_id,
            "title": "Run `pytest tests/test_auth.py`",
            "options": [{"optionId": "allow_once"}, {"optionId": "reject_once"}],
        })
        if (decision or {}).get("outcome", {}).get("optionId") == "allow_once":
            self.emit_update(session_id, {"sessionUpdate": "tool_call_update", "status": "completed", "output": "14 passed"})
            self._send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
        else:
            self.emit_update(session_id, {"sessionUpdate": "agent_message_chunk", "text": "Command rejected by user."})
            self._send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "refusal"}})

    async def serve_stdio(self) -> None:
        loop = asyncio.get_running_loop()
        while line := await loop.run_in_executor(None, sys.stdin.readline):
            if stripped := line.strip():
                await self.handle_line(stripped)
        self._log("stdin EOF; shutting down cleanly.")


if __name__ == "__main__":
    asyncio.run(MiniAcpServer().serve_stdio())
```

---

## 8. Key Takeaways & Quick Self-Check

- **Separate the kitchen from ordering channels:** Keep loop state, sandboxing, tools, and credentials in one Core Engine; keep CLIs, IDEs, and web UIs thin.
- **Know MCP vs. ACP:** **MCP** connects *Agent ↔ Tools*; **ACP** connects *Editor ↔ Agent* over bidirectional JSON-RPC 2.0.
- **Keep `stdio` pure and async:** NDJSON only on `stdout`, logs on `stderr`, spawn turn tasks concurrently so callbacks never deadlock, and exit on `stdin` EOF.
- **Design for disconnects & triggers:** Use monotonic `seq` cursors, atomic single-winner approvals, and a deterministic Perception Layer authenticating, deduplicating, normalizing, and trust-tagging webhook/cron triggers.
- **Never leave `localhost` unauthenticated:** Prefer `0600` Unix sockets; on `127.0.0.1` HTTP/WS require a random bearer token plus strict `Host`/`Origin` validation against CSWSH and DNS rebinding.

### Quick Self-Check

1. **What is the difference between MCP (Model Context Protocol) and ACP (Agent Client Protocol)?**
   <details>
   <summary>Show Answer</summary>
   **MCP** standardizes how an agent talks downward to *tools, databases, and external resources* (Agent $\leftrightarrow$ Tools). **ACP** standardizes how a *code editor or IDE* talks to a *coding agent*: covering session creation, streaming thoughts/diffs, unsaved file access, and native permission dialogs (Editor $\leftrightarrow$ Agent). A single harness often speaks both simultaneously.
   </details>

2. **Why is an unauthenticated local agent server listening on `http://127.0.0.1:4096` (or `ws://127.0.0.1:4096`) a severe security vulnerability even though it is not exposed to the internet?**
   <details>
   <summary>Show Answer</summary>
   Any malicious webpage open in the developer's browser can connect to `ws://127.0.0.1:4096` via **Cross-Site WebSocket Hijacking (CSWSH)** (since browsers do not enforce Same-Origin Policy on WebSocket opens) or reach HTTP endpoints via **DNS rebinding**. Because a coding agent can edit files and run shell commands, that webpage gains instant remote code execution on the developer's machine unless protected by Unix sockets (`0600`) or a bearer token + strict `Origin`/`Host` validation.
   </details>

3. **How do monotonic `seq` numbers let a CLI or web client survive a Wi-Fi drop without losing or duplicating streaming tokens?**
   <details>
   <summary>Show Answer</summary>
   The daemon assigns every emitted event an increasing integer (`1, 2, 3, ...`) and stores recent events in a ring buffer/log. When the client reconnects, it sends its last received `seq` (e.g., `afterSeq: 45` or HTTP `Last-Event-ID: 45`). The daemon replays events `46..N` in exact order and then switches seamlessly back to live streaming.
   </details>

4. **Why does an ACP server call `fs/read_text_file` back on the Editor instead of always reading the file directly from disk?**
   <details>
   <summary>Show Answer</summary>
   When a developer is actively editing code in an IDE, their latest changes often live in **unsaved editor buffers** that haven't been flushed to disk yet. Calling `fs/read_text_file` on the Editor lets the agent see the exact live buffer the human sees, and lets the Editor enforce workspace boundaries and track edits cleanly.
   </details>

---

[← 34. TUI / CLI Event Rendering](./34-tui-cli-event-rendering.md) | [Table of Contents](../README.md) | [36. Checkpointing, Snapshots & Rollback →](../07-reliability-and-evaluation/36-checkpointing-snapshots-and-rollback.md)
