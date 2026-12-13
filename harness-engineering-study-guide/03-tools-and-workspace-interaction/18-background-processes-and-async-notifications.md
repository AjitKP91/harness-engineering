> **Module 3: Tools & Workspace Interaction** | Prerequisites: Chapter 17 | Reading Time: ~13 min
>
> [← 17. Shell & PTY Session Management](./17-shell-and-pty-session-management.md) | [Table of Contents](../README.md) | [19. Model Context Protocol (MCP) Client Architecture →](./19-model-context-protocol-mcp-client-architecture.md)

# 18. Background Processes & Async Notifications

Synchronous 30-second timeouts work for `git status`, not for *"Start the dev server, verify checkout in a browser, and run the 4-minute Rust build."* **A dev server is meant to run indefinitely**, and long builds shouldn't freeze the agent or burn tokens polling `sleep 10`. That is the job of **background process management and event-driven async notifications**.

---

## 1. The Simple Idea: Coffee Counter, Pizza Buzzer & Espresso Machine

A busy café handles three kinds of work differently:
1. **Drip coffee (Short synchronous command):** Wait 3 seconds at the counter and take your cup.
2. **Brick-oven pizza (Long finite background job):** Take a **plastic buzzer (`task_id`)**, do other work, and react the instant it vibrates (**async notification**) instead of asking *"Done yet?"* every 15 seconds.
3. **Espresso machine (Indefinite daemon):** Meant to stay warm all day; never fires a "still running!" alarm, and gets shut off at closing time (session end).

**What breaks without separating these three?** Dev servers deadlock until killed; `sleep` polling loops waste 10 LLM turns and tokens; chatty logs OOM-crash the harness; and forgotten daemons leave ports (`3000`, `5173`) jammed with `EADDRINUSE`.

---

## 2. Why This Matters in a Real Agent Harness

- **End-to-end verification:** Lets agents boot local backends/frontends, test live endpoints or browsers (Ch. 20), inspect logs on `500` errors, and tear servers down cleanly.
- **Zero-token waiting:** Event-driven wakeups let the agent go idle at zero token cost during a 3-minute build instead of polling.
- **Concurrency & host stability:** Agents keep reading/editing while builds run, while ring buffers and `-PGID` reapers protect laptop RAM and ports.

---

## 3. The Big Picture

Short commands stay synchronous, while slow builds and daemons promote cleanly into a background registry with ring-buffered logs and reactive wakeups:

```mermaid
flowchart TD
    CALL["LLM calls run_command(cmd, WaitMsBeforeAsync, IsDaemon)"] --> SPAWN["Spawn in new PGID + attach Ring Buffer & Disk Log"]
    SPAWN --> RACE{"Finishes within WaitMsBeforeAsync?"}

    RACE -- "Yes (fast command)" --> SYNC["Return exit code + cleaned output synchronously"]
    RACE -- "No (still running)" --> BG["Register in Background Task Table (state = running)"]

    BG --> RET["Return task_id + log_path + initial preview immediately"]
    RET --> AGENT["Agent does other work OR ends turn (0 tokens while waiting)"]

    BG --> MON["Background Monitor watches Process Exit & NotificationTimeout"]
    MON -- "Process exits / fails" --> EVT["Push structured task_completed event to Agent Wakeup Queue"]
    MON -- "Finite job still running past NotificationTimeout" --> STALL["Push task_still_running reminder (skipped for IsDaemon=true)"]

    EVT --> WAKE["Harness wakes Agent Loop automatically"]
    STALL --> WAKE
    WAKE --> INSPECT["Agent optionally calls manage_task(status / send_input / kill) or reads log file"]

    EXIT["Session ends / SIGINT / Harness Crash"] --> REAP["Process Group Reaper kills all session-scoped -PGIDs"]
```

---

## 4. Deep Dive

### 4.1 Three Command Archetypes

| Archetype | Examples | Expected to Exit? | Sync Wait | Notification Behavior | Session-End Cleanup |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **1. Short Command** | `git status`, `rg`, single unit test | Yes (<5–10s) | High (5–10s) | Synchronous return; no async event. | Already exited. |
| **2. Long Finite Job** | `cargo build`, full `pytest`, `docker build` | Yes (30s–15m) | Medium (~5s) | Notify on **exit/fail** + optional **stall reminder** (`NotificationTimeoutSeconds`). | Kill `-PGID`. |
| **3. Indefinite Daemon** | `npm run dev`, `vite`, `uvicorn --reload`, `tsc --watch` | **No** | Tiny (**500ms**) | Notify **only on unexpected crash** (never fire stall alarms!). | Kill `-PGID` (unless user opted into persistent daemon). |

Setting `IsDaemon=True` prevents both a pointless 10s wait on startup and a false "still running!" alarm that tricks the agent into killing its own dev server.

---

### 4.2 Synchronous Wait Budgets (`WaitMsBeforeAsync`) & Auto-Backgrounding

Instead of making the LLM guess command duration up front, race **(A) process exit** against **(B) `WaitMsBeforeAsync`**:
- **Finishes in time:** Return normal synchronous `{status: "completed", exit_code, duration_ms, output}`.
- **Timer fires first:** Keep the process running, register `task_id`, and return `{status: "running", task_id, is_daemon, log_path, output_preview, hint: "Wait for automatic notification; do not poll with sleep."}`.

**Three key rules:**
1. **Wait ~500ms (not 0ms) on daemons** so instant crashes (`command not found`, syntax error, `EADDRINUSE`) surface immediately in the same turn.
2. **Never auto-background bare `sleep`:** Backgrounding `sleep 30` after 5s makes a confused model think its sleep ended early and loop forever.
3. **Human escape hatch (`Ctrl+B`):** Let users background a slow foreground build manually without killing it.

---

### 4.3 Dual-Sink Log Capture, `manage_task` & Startup Readiness

A chatty dev server can emit 50 MB of hot-reload logs and OOM-crash an unbounded in-memory string. Use **Dual-Sink Log Capture**:

```mermaid
flowchart LR
    Stream["Child stdout / stderr stream"]
    Ring["1. In-Memory Ring Buffer (fixed cap, e.g. 64 KB)\n• O(1) bounded RAM forever\n• Instant recent tail for manage_task(action='status')"]
    Disk["2. Append-Only Disk Log File (logs/bg_7f9a2c.log)\n• Full historical record outside LLM context (Ch. 11)\n• Searchable with grep / paginated read_file on demand\n• Optionally capped/rotated (e.g. 50 MB max)"]

    Stream --> Ring
    Stream --> Disk
```

Expose one compact **`manage_task`** tool (avoiding tool bloat, Ch. 03) with 4 actions: **`list`** (active/recent tasks + elapsed time), **`status`** (`task_id`, tail or cursor-tracked new bytes since last read), **`send_input`** (write keystrokes to interactive `stdin`/PTY), and **`kill`** (`-PGID` `SIGTERM` → grace → `SIGKILL`).

**Avoiding the `ECONNREFUSED` startup race:** A backgrounded `uvicorn` server may need 1.8s to bind port `8000` after returning at 500ms. Surface the 500ms preview (often showing `"Uvicorn running"` or instant traceback) and verify readiness with bounded retries (`curl --retry 5 --retry-connrefused --retry-delay 1`) or log-pattern readiness checks.

---

### 4.4 Event-Driven Reactive Wakeups vs. `sleep` Polling

Invert control flow so the agent **never** runs `sleep 10` → `status` → `sleep 15` (wasting 5+ full LLM calls and prompt tokens):
1. Agent finishes any parallel work and yields its turn (`end_turn`, **0 tokens while waiting**).
2. An async waiter monitors the process handle at ~0% CPU.
3. On exit, the harness pushes a compact `<task_notification>` (task ID, command, `exit_code`, `duration_seconds`, `log_path`, cleaned `tail_output`) into the wakeup queue and automatically resumes the loop.
4. **Stall reminders (`NotificationTimeoutSeconds`, finite jobs only):** If still running after e.g. 60–120s, push a `task_still_running` event with latest output and `idle_seconds` so the agent distinguishes active compiling from a deadlocked hang.
5. **Coalesce bursts (~250ms window):** If 4 parallel test shards finish within 200ms, batch their notifications into one turn instead of triggering 4 redundant LLM calls.

---

### 4.5 Cleanup Guarantees Across All Three Exit Paths

| Exit Scenario | Runs `finally`/`atexit`? | Required Defense |
| :--- | :---: | :--- |
| **1. Graceful Exit (`/exit`)** | Yes | Iterate Task Registry → `SIGTERM` to `-PGID` → grace wait → `SIGKILL`. |
| **2. Signal (`SIGINT`/`SIGTERM`)** | Only with signal handlers | Trap `SIGINT`/`SIGTERM`, run `-PGID` reaper, then exit. |
| **3. Hard Crash (`kill -9`, OOM, segfault)** | **NEVER** | **OS-level parent-death binding** + startup PID ledger check. |

**OS kernel defenses for `SIGKILL` hard crashes:**
- **Linux:** Call `prctl(PR_SET_PDEATHSIG, SIGTERM)` (or bind inside a cgroup/subreaper) so the kernel signals children immediately when the parent dies.
- **Windows:** Assign background trees to a **Job Object** with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
- **macOS (Sentinel Pipe Pattern):** Because macOS lacks `PR_SET_PDEATHSIG`, keep the write-end of an OS pipe open in the harness and block a tiny watchdog on the read-end; on `kill -9`, the kernel closes the write-end, delivering instant `EOF` to the watchdog, which kills `-PGID`.
- **Fallback Ledger:** Store `(pgid, start_time, command)` on disk; always verify process creation timestamp before signaling recovered PIDs so you never kill an unrelated process that reused a PID after reboot!

---

## 5. How Real Harnesses Do It

- **Claude Code:** Supports explicit `run_in_background: true`, automatic threshold backgrounding, and `Ctrl+B`, exposing `/tasks` and `TaskStop`, and replaced polling `TaskOutput` with automatic completion notifications + disk log paths.
- **OpenAI Codex CLI:** Manages background PTY terminals in `unified_exec` with `/ps` and `/stop`, plus an optional cross-session daemon mode with explicit `--no-daemon` opt-out controls.
- **Gemini CLI:** Returns `Background PIDs` immediately and makes completion handling configurable via `backgroundCompletionBehavior` (`"silent"`, `"notify"`, or `"inject"`).
- **Antigravity:** Pairs `WaitMsBeforeAsync`, explicit `IsDaemon`, finite-job `NotificationTimeoutSeconds`, a unified `manage_task` tool, and a reactive wakeup queue forbidding shell `sleep` polling.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Agent polling builds with `sleep 10` + `status` | Push automatic completion wakeups, instruct *"do not poll with sleep"* in return payload, and let the turn go idle. |
| Unbounded in-memory log strings OOM-crashing harness | Capture live output in a fixed-byte ring buffer (e.g., 64 KB) + capped disk log file. |
| Firing stall warnings on `vite` / `uvicorn` daemons | Distinguish `IsDaemon=True` (exit-only notifications) from finite jobs (`NotificationTimeoutSeconds`). |
| Calling `curl localhost:8000` 100ms after starting server (`ECONNREFUSED`) | Wait ~500ms upfront for instant crashes and probe readiness with bounded retries (`--retry-connrefused`). |
| 10 parallel jobs waking the LLM 10 separate times | Drain and coalesce queued notifications (~250ms window) into a single turn. |
| Killing reused PIDs from yesterday's crash ledger after reboot | Verify recorded process **creation timestamp** (or executable name) alongside PID/PGID before signaling. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python (`asyncio`) `BackgroundTaskManager`** implementing fixed-byte `ByteRingBuffer` + disk log tee, `WaitMsBeforeAsync` auto-backgrounding, `IsDaemon` vs. finite-job stall alarms, zero-polling reactive `wakeup_queue` notifications, and `-PGID` shutdown cleanup.

```python
import asyncio
import os
import secrets
import signal
import tempfile
import time
from collections import deque
from dataclasses import dataclass, field


class ByteRingBuffer:
    """Fixed-capacity O(1)-RAM ring buffer bounded strictly by byte length."""

    def __init__(self, max_bytes: int = 64 * 1024) -> None:
        self.max_bytes = max_bytes
        self._chunks: deque[bytes] = deque()
        self._size = 0

    def append(self, data: bytes) -> None:
        if not data:
            return
        if len(data) >= self.max_bytes:
            self._chunks.clear()
            self._chunks.append(data[-self.max_bytes:])
            self._size = self.max_bytes
            return
        self._chunks.append(data)
        self._size += len(data)
        while self._size > self.max_bytes and self._chunks:
            self._size -= len(self._chunks.popleft())

    def read_text(self, tail_chars: int = 4000) -> str:
        return b"".join(self._chunks).decode("utf-8", errors="replace")[-tail_chars:]


@dataclass
class ManagedTask:
    task_id: str
    command: str
    is_daemon: bool
    proc: asyncio.subprocess.Process
    log_path: str
    ring: ByteRingBuffer = field(default_factory=ByteRingBuffer)
    started_at: float = field(default_factory=time.monotonic)
    last_output_at: float = field(default_factory=time.monotonic)
    state: str = "running"  # "running" | "completed" | "failed" | "killed"
    backgrounded: bool = False
    exit_code: int | None = None
    _watcher: asyncio.Task | None = None
    _alarm: asyncio.Task | None = None


class BackgroundTaskManager:
    def __init__(self, wakeup_queue: asyncio.Queue[dict]) -> None:
        self.wakeup_queue = wakeup_queue
        self.tasks: dict[str, ManagedTask] = {}
        self.log_dir = tempfile.mkdtemp(prefix="harness-bg-")

    async def run_command(
        self, command: str, wait_ms: int = 5000, is_daemon: bool = False, notify_timeout_s: float | None = 60.0
    ) -> dict:
        task_id = f"bg_{secrets.token_hex(4)}"
        log_path = os.path.join(self.log_dir, f"{task_id}.log")
        proc = await asyncio.create_subprocess_shell(
            command, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, start_new_session=True,
        )
        task = ManagedTask(task_id, command, is_daemon, proc, log_path)
        self.tasks[task_id] = task
        done_event = asyncio.Event()
        task._watcher = asyncio.create_task(self._pump_and_wait(task, done_event))

        effective_wait_s = (min(wait_ms, 500) if is_daemon else wait_ms) / 1000.0
        try:
            await asyncio.wait_for(done_event.wait(), timeout=effective_wait_s)
            return {
                "status": task.state, "exit_code": task.exit_code,
                "duration_ms": int((time.monotonic() - task.started_at) * 1000),
                "output": task.ring.read_text(),
            }
        except asyncio.TimeoutError:
            task.backgrounded = True
            if not is_daemon and notify_timeout_s:
                task._alarm = asyncio.create_task(self._stall_alarm(task, notify_timeout_s))
            return {
                "status": "running", "task_id": task_id, "is_daemon": is_daemon, "log_path": log_path,
                "output_preview": task.ring.read_text(1500),
                "hint": "Running in background. Wait for automatic notification; do not poll with sleep.",
            }

    async def _pump_and_wait(self, task: ManagedTask, done_event: asyncio.Event) -> None:
        assert task.proc.stdout is not None
        with open(task.log_path, "wb") as log_file:
            while chunk := await task.proc.stdout.read(4096):
                task.ring.append(chunk)
                log_file.write(chunk)
                log_file.flush()
                task.last_output_at = time.monotonic()

        code = await task.proc.wait()
        task.exit_code = code
        if task.state == "running":
            task.state = "completed" if code == 0 else "failed"
        if task._alarm and not task._alarm.done():
            task._alarm.cancel()
        done_event.set()

        if task.backgrounded and task.state != "killed":
            await self.wakeup_queue.put({
                "event": "task_exited", "task_id": task.task_id, "command": task.command,
                "is_daemon": task.is_daemon, "state": task.state, "exit_code": code,
                "duration_s": round(time.monotonic() - task.started_at, 2),
                "log_path": task.log_path, "tail_output": task.ring.read_text(2000),
            })

    async def _stall_alarm(self, task: ManagedTask, timeout_s: float) -> None:
        await asyncio.sleep(timeout_s)
        if task.state == "running":
            await self.wakeup_queue.put({
                "event": "task_still_running", "task_id": task.task_id, "command": task.command,
                "elapsed_s": round(time.monotonic() - task.started_at, 1),
                "idle_s": round(time.monotonic() - task.last_output_at, 1),
                "tail_output": task.ring.read_text(1500),
            })

    def get_status(self, task_id: str) -> dict:
        t = self.tasks[task_id]
        return {
            "task_id": t.task_id, "state": t.state, "is_daemon": t.is_daemon, "exit_code": t.exit_code,
            "elapsed_s": round(time.monotonic() - t.started_at, 1), "log_path": t.log_path,
            "recent_output": t.ring.read_text(3000),
        }

    async def kill_task(self, task_id: str, grace_s: float = 3.0) -> None:
        t = self.tasks[task_id]
        if t.state != "running":
            return
        t.state = "killed"
        if t._alarm and not t._alarm.done():
            t._alarm.cancel()
        try:
            os.killpg(t.proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            await asyncio.wait_for(t.proc.wait(), timeout=grace_s)
        except asyncio.TimeoutError:
            try:
                os.killpg(t.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await t.proc.wait()

    async def shutdown_all(self) -> None:
        running = [tid for tid, t in self.tasks.items() if t.state == "running"]
        await asyncio.gather(*(self.kill_task(tid) for tid in running))
```

---

## 8. Key Takeaways & Quick Self-Check

- **Separate short commands, finite jobs, and indefinite daemons:** Finite jobs expect exit and use stall alarms; daemons notify only on unexpected crashes.
- **Auto-background via `WaitMsBeforeAsync`:** Fast commands stay synchronous; slow jobs promote cleanly; daemons wait ~500ms to catch instant startup crashes.
- **Pair a ring buffer with a disk log:** Fixed 64 KB RAM keeps status instant and OOM-free while disk logs retain full searchable history.
- **Replace `sleep` polling with reactive wakeups:** Let the agent go idle at zero token cost and coalesce burst completions cleanly.
- **Guarantee cleanup even on `SIGKILL`:** Combine `-PGID` reapers with kernel parent-death binding (`PR_SET_PDEATHSIG` on Linux, Job Objects on Windows, sentinel pipes on macOS) and timestamp-checked PID ledgers.

### Quick Self-Check

**1. Why wait ~500ms before backgrounding a daemon (`IsDaemon: true`) instead of 0ms or 10,000ms?**
<details>
<summary>Show Answer</summary>
Waiting ~500ms catches immediate crashes (<code>command not found</code>, syntax errors, <code>EADDRINUSE</code>) synchronously in the same turn, while avoiding a wasteful 10s freeze on a healthy dev server that will never exit on its own.
</details>

**2. Why is storing background output in both a 64 KB ring buffer and a disk log file strictly better than either alone?**
<details>
<summary>Show Answer</summary>
A ring buffer alone drops older lines (like early boot stack traces), while unbounded in-memory strings risk OOM-crashing on chatty servers. Pairing both gives O(1)-RAM instant tails for <code>status</code> plus full searchable disk logs via <code>read_file</code>/<code>grep</code>.
</details>

**3. Your agent launches a 3-minute Docker build and runs `sleep 30` five times to poll progress. What feature is missing, and why is it costly?**
<details>
<summary>Show Answer</summary>
<strong>Event-driven reactive wakeups.</strong> Every <code>sleep</code> turn resends the entire conversation history in a full LLM call just to learn nothing changed, wasting tokens and adding post-build lag. Reactive wakeups let the agent sleep at zero token cost and resume the instant the build exits.
</details>

**4. You install `atexit` and `SIGINT`/`SIGTERM` handlers to kill `-PGID`s, yet orphan dev servers still survive when the harness gets OOM-killed (`SIGKILL`). Why, and how do you fix it on macOS vs. Linux?**
<details>
<summary>Show Answer</summary>
<code>SIGKILL</code> terminates the process immediately in the kernel so no user-space cleanup runs. Use kernel-enforced parent-death detection: <code>PR_SET_PDEATHSIG</code> (or cgroups) on Linux, Job Objects (<code>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</code>) on Windows, and an inherited <strong>sentinel pipe</strong> on macOS (closing the write-end sends instant EOF to a watchdog that kills <code>-PGID</code>).
</details>

---

[← 17. Shell & PTY Session Management](./17-shell-and-pty-session-management.md) | [Table of Contents](../README.md) | [19. Model Context Protocol (MCP) Client Architecture →](./19-model-context-protocol-mcp-client-architecture.md)
