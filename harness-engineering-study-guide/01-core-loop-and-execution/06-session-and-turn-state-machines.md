> **Module 1: Core Loop & Execution** | Prerequisites: Chapters 01–05 | Reading Time: ~12 min
>
> [← 05. Error Recovery, Retries & Infinite-Loop Detection](./05-error-recovery-retries-and-infinite-loop-detection.md) | [Table of Contents](../README.md) | [07. System Prompt Assembly & Instruction Hierarchy →](../02-context-and-memory/07-system-prompt-assembly-and-instruction-hierarchy.md)

# 06. Session & Turn State Machines

A 20-line `while True:` loop feels clean until real users arrive: someone hits `Ctrl+C` mid-stream, walks away from a `[y/N]` approval prompt for 10 minutes, loses power mid-tool-call and runs `--resume` the next morning, or submits a message while context compaction is running.

An ad-hoc loop guarded by boolean flags (`is_streaming`, `is_waiting_approval`, `is_cancelling`) collapses under these events. The fix is an **explicit Finite State Machine (FSM)** paired with an **append-only session log**.

---

## 1. The Simple Idea: An Automatic Washing Machine

A washing machine doesn't track random overlapping flags like `is_spinning = True` and `door_open = True` at the same time. It is always in **one named state** (`IDLE`, `FILLING`, `WASHING`, `SPINNING`, `PAUSED`, `ERROR`) with **explicit legal transitions** so the door can never unlock at 1,200 RPM.

A **Session & Turn State Machine** gives your harness the same discipline:
1. Exactly **one active state** at every moment.
2. Only **explicitly allowed transitions** can occur.
3. Every interrupt (`Ctrl+C`, denial, timeout, crash) follows a clean cleanup path that leaves history valid before returning to `idle`.

**What breaks without an explicit state machine?**
- **Double-submit races:** Hitting Enter twice starts two overlapping loops that scramble `messages`.
- **Poisoned history on `Ctrl+C`:** Exiting early leaves an assistant `tool_use` without a matching `tool_result`, breaking every future `--resume` with HTTP `400`.
- **Zombie UI states:** Spinners or stale approval prompts stay stuck on screen after errors or cancels.

---

## 2. Why This Matters in a Real Agent Harness

- **Decouples engine from UI:** A TUI, IDE sidebar, web app, or headless CI runner simply subscribes to state transitions (`idle → streaming → awaiting_approval → executing_tools → idle`).
- **Guarantees API invariants:** Turns are committed in atomic `tool_use`/`tool_result` pairs or repaired cleanly on cancel.
- **Makes `--resume` and crash recovery reliable:** Persisting each completed event durably to disk means terminal closes or crashes never lose hours of work.

---

## 3. The Big Picture

Every harness tracks two nested lifecycles: a **Session** (the full persisted conversation over hours/days) and a **Turn** (one user prompt running one or more LLM/tool cycles until returning to `idle`):

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> compacting: "Context near limit"
    idle --> streaming: "User submits prompt"
    compacting --> streaming: "Compaction complete"
    compacting --> error: "Compaction failed"

    streaming --> idle: "stop_reason = end_turn"
    streaming --> awaiting_approval: "Tool needs permission"
    streaming --> executing_tools: "All tools auto-approved"
    streaming --> cancelled: "User Ctrl+C / Cancel"
    streaming --> error: "Fatal API / stream error"

    awaiting_approval --> executing_tools: "User approves"
    awaiting_approval --> streaming: "User denies (send denial tool_result)"
    awaiting_approval --> cancelled: "User cancels turn"

    executing_tools --> streaming: "All tool_results ready"
    executing_tools --> compacting: "Results pushed context over limit"
    executing_tools --> cancelled: "User Ctrl+C / Cancel"
    executing_tools --> error: "Circuit breaker / fatal error"

    cancelled --> idle: "Repair history & release locks"
    error --> idle: "Surface error & await next input"
```

Notice the bottom two edges: **`cancelled → idle`** and **`error → idle`**. Neither is a dead end; both run cleanup/history repair so the user can keep working in the same session.

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Why Ad-Hoc `while` Loops Break

Look at the classic day-one prototype:

```python
is_streaming = False
is_waiting_approval = False

async def handle_user_message(text: str) -> None:
    messages.append({"role": "user", "content": text})
    while True:
        is_streaming = True
        resp = await llm.stream(messages)
        is_streaming = False
        messages.append(resp)  # DANGER: Committed before tool_results exist!
        for call in resp.tool_calls:
            if needs_approval(call) and not await ask_user(call):
                return  # BUG: Exited with an orphan tool_use in messages!
            messages.append(await run_tool(call))
```

Three bugs hide in 12 lines: (1) denying approval returns early, leaving an **orphan `tool_use`** that crashes the next API call with HTTP `400`; (2) nothing stops re-entrant double-submits while `ask_user()` waits; and (3) raised exceptions leave boolean flags out of sync. Funneling all state changes through one `transition(next_state, reason)` guard against an `ALLOWED_TRANSITIONS` table eliminates these bugs by construction.

---

### 4.2 The 7 Core Session States

| State | What Is Happening | Legal User Actions | Cleanup on Abort |
| :--- | :--- | :--- | :--- |
| **`idle`** | Waiting for next prompt. | Submit prompt, `/compact`, `/resume`, exit. | None. |
| **`streaming`** | Reading LLM SSE deltas (text, thinking, tool JSON). | `Ctrl+C` cancel or queue steering note. | Abort HTTP stream; discard incomplete assistant message. |
| **`awaiting_approval`** | Paused at human `[Allow / Deny]` gate for risky tools. | Approve, Deny, or `Ctrl+C`. | Emit synthetic `"Denied/Cancelled"` `tool_result` per `tool_use_id` (or drop uncommitted turn). |
| **`executing_tools`** | Running approved tools (Ch. 04). | `Ctrl+C` or queue follow-up. | Set cancel signal (`asyncio.Event`), kill subprocess groups, emit `"Cancelled"` results for unfinished calls. |
| **`compacting`** | Summarizing older history (Ch. 10). | `Ctrl+C`. | Abort compaction; keep original pre-compaction history untouched. |
| **`cancelled`** | Brief cleanup transition after abort. | Wait briefly. | Repair history invariants, flush disk log, release locks → `idle`. |
| **`error`** | Fatal error (bad key, exhausted retries, loop breaker). | Read summary; retry or steer. | Ensure history is valid, display diagnostic → `idle`. |

---

### 4.3 Two-Stage `Ctrl+C` & Atomic Cancellation Boundaries

Production CLIs handle `SIGINT` (`Ctrl+C`) in **two stages**:
- **When busy (`streaming`, `awaiting_approval`, `executing_tools`, `compacting`):** The first `Ctrl+C` sets the active turn's **cancellation signal** (`asyncio.Event`), aborts only that turn, repairs history, and returns cleanly to `idle` so the user can redirect the agent.
- **When `idle` (or pressed twice rapidly within ~1.5s):** Flush the session log, reap background child processes, and exit.

**Atomic Turn Rule:** Never persist an assistant `tool_use` turn until you guarantee every `tool_use_id` gets a matching `tool_result`. What clean repair looks like depends on *when* `Ctrl+C` struck:

| Moment of `Ctrl+C` | Clean History Repair Strategy |
| :--- | :--- |
| **1. Mid-stream** | Discard the partial assistant message (or keep streamed prose only, stripping incomplete `tool_use` blocks). |
| **2. During `awaiting_approval`** | Commit the assistant turn paired with synthetic `"Cancelled before approval"` `tool_result`s, **or** drop the uncommitted assistant turn entirely. |
| **3. Mid-`executing_tools` (Tool 1 of 3 already finished)** | **Never erase Tool 1!** It already changed disk. Commit the assistant turn paired with Tool 1's real output + synthetic `"Cancelled by user"` results for Tools 2 and 3. |

---

### 4.4 Protecting Message Invariants (`repair_history`)

Providers reject history with HTTP `400` if any of four invariants break:
1. **No orphan `tool_use`:** Every assistant `tool_use` / `tool_calls` ID must be followed immediately by its matching `tool_result`.
2. **No orphan `tool_result`:** Never leave a `tool_result` without a matching `tool_use` directly above it (common after buggy slicing or compaction).
3. **Strict role alternation:** Merge consecutive `user` messages cleanly (`user → assistant → user`).
4. **No empty content blocks:** Never send `content: []` or `""` after stripping an aborted block.

Run a fast, deterministic `repair_history()` sanitizer (implemented in Section 7) at three checkpoints: **after cancellation/error**, **on `--resume` reload**, and **right before every API call**.

---

### 4.5 Crash-Safe Session Persistence

| Format | How It Works | Trade-Off | Used By |
| :--- | :--- | :--- | :--- |
| **Append-Only JSONL** | Append + flush one versioned JSON record per line (`{"v":1,"type":"message",...}`). | Crash-safe (a power loss only tears the final line); easy to stream, grep, and fork. | Claude Code, Codex CLI (`RolloutRecorder`), Gemini CLI |
| **SQLite (WAL mode)** | Relational tables (`sessions`, `messages`, `parts`). | Fast indexed queries & full-text search across thousands of sessions; binary format requires migrations. | OpenCode |
| **Single `session.json`** | Rewrites entire file each turn. | Simple for tiny scripts; corrupts the whole file on mid-write crash unless using atomic temp-file + `rename()`. | Prototypes only |

**Three disk-safety habits:**
1. **Flush per append** (`flush()` + `os.fsync()` on critical commits) so recent turns don't sit lost in the OS page cache.
2. **Tolerate a torn final JSONL line on reload:** Discard an unparseable trailing line with a warning, then run `repair_history()` to close any dangling `tool_use`.
3. **Guard against concurrent `--resume` with OS locks (`flock`) or PID-checked lockfiles:** Verify the recorded PID is alive so a hard crash (`kill -9`) never leaves a stale lock blocking the user.

---

## 5. How Real Harnesses Do It

- **OpenAI Codex CLI (`codex-rs`):** Wraps turns in an explicit `TurnContext` and logs every item and state change via `RolloutRecorder` to append-only JSONL, enabling `--resume`, forking, and replay.
- **Claude Code:** Stores per-project append-only JSONL sessions with parent/child UUIDs (for branching and compaction) and makes `Escape`/`Ctrl+C` cancel the active turn cleanly back to `idle`.
- **Gemini CLI:** Decouples its terminal UI from `CoreToolScheduler`, driving every tool call through explicit `toolCallStatus` states (`validating` → `awaiting_approval` → `executing` → terminal).
- **OpenCode:** Persists sessions and typed message parts in a structured local store so TUI, desktop, and web clients can attach and resume cleanly.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Stale session lockfiles after `kill -9` or power loss | Use OS advisory locks (`flock`, auto-released on process exit) or PID liveness checks. |
| Saving partial `tool_use` blocks on mid-stream `Ctrl+C` | Keep streaming buffers ephemeral; commit only completed messages (or strip incomplete tool blocks). |
| Multiple `SIGINT` handlers killing the CLI immediately | Register one top-level `SIGINT` handler: cancel active turn if busy; exit cleanly if `idle` (or double-pressed). |
| Breaking `--resume` after adding a new event field | Version every JSONL record (`"v": 1`) and ignore unknown event types on read. |
| Allowing overlapping turns while `state != "idle"` | Reject or queue incoming prompts until the current turn transitions back to `idle`. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python (`asyncio`) Session & Turn State Machine** combining validated transitions (`ALLOWED_TRANSITIONS`), crash-safe append-only JSONL persistence with torn-line recovery, `repair_history()`, `asyncio.Event` turn cancellation, and atomic `tool_use`/`tool_result` pair commits.

```python
import asyncio
import json
import os
import time
from enum import Enum
from pathlib import Path
from typing import Any, Awaitable, Callable


class SessionState(str, Enum):
    IDLE = "idle"
    COMPACTING = "compacting"
    STREAMING = "streaming"
    AWAITING_APPROVAL = "awaiting_approval"
    EXECUTING_TOOLS = "executing_tools"
    CANCELLED = "cancelled"
    ERROR = "error"


ALLOWED_TRANSITIONS: dict[SessionState, set[SessionState]] = {
    SessionState.IDLE: {SessionState.COMPACTING, SessionState.STREAMING},
    SessionState.COMPACTING: {SessionState.STREAMING, SessionState.IDLE, SessionState.CANCELLED, SessionState.ERROR},
    SessionState.STREAMING: {
        SessionState.IDLE, SessionState.AWAITING_APPROVAL,
        SessionState.EXECUTING_TOOLS, SessionState.CANCELLED, SessionState.ERROR,
    },
    SessionState.AWAITING_APPROVAL: {SessionState.EXECUTING_TOOLS, SessionState.STREAMING, SessionState.CANCELLED},
    SessionState.EXECUTING_TOOLS: {SessionState.STREAMING, SessionState.COMPACTING, SessionState.CANCELLED, SessionState.ERROR},
    SessionState.CANCELLED: {SessionState.IDLE},
    SessionState.ERROR: {SessionState.IDLE},
}


def repair_history(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Enforce provider invariants: pair every tool_use, drop orphan tool_results, merge adjacent user turns."""
    clean: list[dict[str, Any]] = []
    i = 0
    while i < len(messages):
        msg = messages[i]
        content = msg["content"]
        blocks = content if isinstance(content, list) else [{"type": "text", "text": str(content)}]

        if msg["role"] == "assistant":
            clean.append({"role": "assistant", "content": blocks})
            uses = [b for b in blocks if b.get("type") == "tool_use"]
            if uses:
                found: dict[str, dict[str, Any]] = {}
                extras: list[dict[str, Any]] = []
                if i + 1 < len(messages) and messages[i + 1]["role"] == "user":
                    nxt = messages[i + 1]["content"]
                    nxt_blocks = nxt if isinstance(nxt, list) else [{"type": "text", "text": str(nxt)}]
                    for b in nxt_blocks:
                        if b.get("type") == "tool_result":
                            found[b["tool_use_id"]] = b
                        else:
                            extras.append(b)
                    i += 1
                results = [
                    found.get(tu["id"], {
                        "type": "tool_result", "tool_use_id": tu["id"], "is_error": True,
                        "content": "Interrupted before tool result was recorded.",
                    })
                    for tu in uses
                ]
                clean.append({"role": "user", "content": results + extras})
        else:
            non_results = [b for b in blocks if b.get("type") != "tool_result"]
            if non_results:
                if clean and clean[-1]["role"] == "user":
                    clean[-1]["content"].extend(non_results)
                else:
                    clean.append({"role": "user", "content": non_results})
        i += 1
    return clean


class JsonlSessionStore:
    def __init__(self, file_path: Path) -> None:
        self.file_path = file_path
        file_path.parent.mkdir(parents=True, exist_ok=True)

    def append(self, msg: dict[str, Any]) -> None:
        record = json.dumps({"v": 1, "type": "message", "ts": time.time(), "msg": msg})
        with self.file_path.open("a", encoding="utf-8") as fh:
            fh.write(record + "\n")
            fh.flush()
            os.fsync(fh.fileno())

    def load_and_repair(self) -> list[dict[str, Any]]:
        if not self.file_path.exists():
            return []
        lines = [ln for ln in self.file_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        loaded: list[dict[str, Any]] = []
        for idx, line in enumerate(lines):
            try:
                rec = json.loads(line)
                if rec.get("type") == "message" and "msg" in rec:
                    loaded.append(rec["msg"])
            except json.JSONDecodeError:
                if idx == len(lines) - 1:
                    print("[session] Discarded torn final JSONL line during crash recovery.")
        return repair_history(loaded)


class AgentSession:
    def __init__(self, store: JsonlSessionStore) -> None:
        self.store = store
        self.state = SessionState.IDLE
        self.messages = store.load_and_repair()  # Auto-heal crashed sessions on startup
        self._cancel: asyncio.Event | None = None

    def _transition(self, nxt: SessionState, reason: str) -> None:
        if nxt not in ALLOWED_TRANSITIONS[self.state]:
            raise RuntimeError(f"Illegal transition: {self.state.value} -> {nxt.value} ({reason})")
        self.state = nxt

    def _commit(self, msg: dict[str, Any]) -> None:
        self.messages.append(msg)
        self.store.append(msg)

    def cancel_active_turn(self) -> bool:
        if self.state == SessionState.IDLE or not self._cancel:
            return False
        self._cancel.set()
        return True

    async def run_turn(
        self,
        user_text: str,
        call_model: Callable[[list[dict[str, Any]], asyncio.Event], Awaitable[dict[str, Any]]],
        approve_tool: Callable[[str, asyncio.Event], Awaitable[bool]],
        run_tool: Callable[[str, dict[str, Any], asyncio.Event], Awaitable[str]],
    ) -> None:
        if self.state != SessionState.IDLE:
            raise RuntimeError(f"Session busy in '{self.state.value}' state.")

        self._cancel = asyncio.Event()
        cancel = self._cancel
        self._commit({"role": "user", "content": [{"type": "text", "text": user_text}]})

        try:
            self._transition(SessionState.STREAMING, "User prompt")
            while True:
                assistant_msg = await call_model(self.messages, cancel)
                uses = [b for b in assistant_msg["content"] if b.get("type") == "tool_use"]
                if not uses:
                    self._commit(assistant_msg)
                    self._transition(SessionState.IDLE, "end_turn")
                    return

                self._transition(SessionState.AWAITING_APPROVAL, f"Checking {len(uses)} tool(s)")
                approved = {tu["id"]: await approve_tool(tu["name"], cancel) for tu in uses}

                results: list[dict[str, Any]] = []
                if any(approved.values()):
                    self._transition(SessionState.EXECUTING_TOOLS, "Running approved tools")
                    for tu in uses:
                        if not approved[tu["id"]]:
                            results.append({"type": "tool_result", "tool_use_id": tu["id"], "is_error": True, "content": "Denied by user."})
                        elif cancel.is_set():
                            results.append({"type": "tool_result", "tool_use_id": tu["id"], "is_error": True, "content": "Cancelled by user."})
                        else:
                            try:
                                out = await run_tool(tu["name"], tu["input"], cancel)
                                results.append({"type": "tool_result", "tool_use_id": tu["id"], "content": out})
                            except Exception as exc:
                                results.append({"type": "tool_result", "tool_use_id": tu["id"], "is_error": True, "content": f"Error: {exc}"})
                else:
                    for tu in uses:
                        results.append({"type": "tool_result", "tool_use_id": tu["id"], "is_error": True, "content": "Denied by user."})

                # Atomic pair commit: assistant tool_use + matching user tool_results together
                self._commit(assistant_msg)
                self._commit({"role": "user", "content": results})

                if cancel.is_set():
                    self._transition(SessionState.CANCELLED, "Cancelled during tools")
                    self._transition(SessionState.IDLE, "Cleanup done")
                    return
                self._transition(SessionState.STREAMING, "Next LLM turn")
        except Exception as exc:
            self._transition(SessionState.CANCELLED if cancel.is_set() else SessionState.ERROR, str(exc))
            self.messages = repair_history(self.messages)
            self._transition(SessionState.IDLE, "Recovered to idle")
        finally:
            self._cancel = None
```

Even if the process gets killed with `SIGKILL` right between the two `_commit()` calls, `load_and_repair()` automatically patches the dangling `tool_use` on `--resume`.

---

## 8. Key Takeaways & Quick Self-Check

- **Replace boolean soup with a Finite State Machine:** Model explicit states (`idle`, `streaming`, `awaiting_approval`, `executing_tools`, `compacting`, `cancelled`, `error`) and enforce legal transitions in one place.
- **Make `Ctrl+C` cancel the turn, not the whole app:** Use a per-turn cancellation event (`asyncio.Event`) to move cleanly through `cancelled → idle`, keeping the session alive.
- **Guard message invariants religiously:** Never leave orphan `tool_use`, orphan `tool_result`, or broken role alternation; run `repair_history()` on load, on abort, and before API calls.
- **Never erase completed side effects on cancel:** If Tool 1 already edited a file before `Ctrl+C` aborted Tool 2, keep Tool 1's real result and mark Tool 2 as cancelled.
- **Persist append-only JSONL (or WAL SQLite) to disk:** Flush per event, discard torn trailing lines on crash recovery, and use `flock` or PID-checked locks so crashes never block `--resume`.

### Quick Self-Check

**1. A user denies a tool call at the `awaiting_approval` prompt (`rm -rf build`). Why is simply returning early from the loop without appending a `tool_result` a critical bug?**
<details>
<summary>Show Answer</summary>

If the assistant message containing the `tool_use` block was already added to conversation history, returning without a matching `tool_result` leaves an **orphan `tool_use`**. On the user's next prompt, the LLM API rejects the request with HTTP `400 Bad Request`. Always pair it with a `"Denied by user"` `tool_result` (recommended) or avoid committing the assistant message at all.
</details>

**2. Why is an append-only JSONL file safer for crash recovery than overwriting a single `session.json` file after every turn?**
<details>
<summary>Show Answer</summary>

If power fails halfway through overwriting `session.json`, the whole file can be truncated or corrupted. With append-only JSONL, every prior turn is already safely on disk; a crash mid-write can only tear the final line, which the loader discards while preserving the rest of the session.
</details>

**3. Suppose a turn runs 3 tools sequentially. Tool 1 (`edit_file`) succeeds, and the user hits `Ctrl+C` while Tool 2 (`pytest`) is running. Should you roll back and delete the entire assistant message (including Tool 1) from history?**
<details>
<summary>Show Answer</summary>

**No!** Tool 1 already modified a file on disk. Deleting Tool 1 hides the agent's own edit from its next turn. Keep the assistant message, record Tool 1's actual result, kill Tool 2's subprocess, and emit synthetic `"Cancelled by user"` `tool_result`s for Tools 2 and 3.
</details>

**4. What happens if a user tries to submit a new prompt while the session state is `streaming`?**
<details>
<summary>Show Answer</summary>

Because the state machine forbids starting a second concurrent turn whenever `state != SessionState.IDLE`, it prevents race conditions on `messages`. Instead, the harness queues the prompt as a **steering message** (injected at the next safe boundary) or holds it until the active turn returns to `idle`.
</details>

---

[← 05. Error Recovery, Retries & Infinite-Loop Detection](./05-error-recovery-retries-and-infinite-loop-detection.md) | [Table of Contents](../README.md) | [07. System Prompt Assembly & Instruction Hierarchy →](../02-context-and-memory/07-system-prompt-assembly-and-instruction-hierarchy.md)
