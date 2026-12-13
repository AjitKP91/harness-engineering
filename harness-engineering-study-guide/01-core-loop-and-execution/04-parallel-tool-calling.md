> **Module 1: Core Loop & Execution** | Prerequisites: Chapters 01–03 | Reading Time: ~11 min
>
> [← 03. Tool Schema Design & Structured Outputs](./03-tool-schema-design-and-structured-outputs.md) | [Table of Contents](../README.md) | [05. Error Recovery, Retries & Infinite-Loop Detection →](./05-error-recovery-retries-and-infinite-loop-detection.md)

# 04. Parallel Tool Calling

So far, we imagined the model requesting **one** tool per turn: read a file, wait, think, read another file, wait again. Asking for six files one by one costs six network round trips, six inference passes, and six full prompt reads just to inspect files sitting on local disk.

Modern LLMs can request **multiple tool calls in a single turn**, and a well-engineered harness runs safe ones **concurrently**. Done right, parallel tool calling cuts exploration latency 3x–6x; done carelessly, it causes lost edits, flaky tests, and broken message history.

---

## 1. The Simple Idea: Parallel Checks vs. Ordered Mutations

Imagine an engineering crew running a 5-item release ticket:
1. Check disk space on the server.
2. Check database replica lag.
3. Check the current Git commit.
4. Apply a schema migration.
5. Run the smoke test suite against the migrated schema.

Items 1–3 only **read** state: three engineers can check them simultaneously. Items 4–5 **mutate and depend on state**: running the smoke tests while the migration is half-written causes random failures.

Parallel tool calling gives your harness two simple rules:
1. **Fan-out:** Accept multiple tool requests in one assistant turn and run safe read-only calls concurrently.
2. **Serialize mutations & fan-in:** Run state-changing calls in strict order, and return a clearly matched result for every single requested ID.

**What breaks without proper parallel handling?**
- **Strictly sequential execution:** Multi-file exploration crawls through slow one-file-per-turn round trips.
- **Blindly parallelizing everything:** Two `edit_file` calls overwrite each other; `run_tests` races ahead of `edit_file`.
- **Dropped result IDs:** If one concurrent tool throws and you omit its `tool_result`, the API rejects the next turn with HTTP `400`.

---

## 2. Why This Matters in a Real Agent Harness

In real coding tasks, **60–80% of early tool calls are pure exploration** (`read_file`, `grep`, `glob`, `git status`, `git diff`):

| Dimension | 1 Tool per Turn (Sequential) | Multi-Tool Turn (Safe Parallelism) |
| :--- | :--- | :--- |
| **Latency** | 5 file reads = 5 LLM round trips (~15–25s) | 1 LLM round trip + concurrent disk I/O (~3–4s) |
| **Input token cost** | Full conversation prefix resent 5 times | Prefix resent **once** for all 5 reads |
| **Data integrity** | Safe only by accident | Requires explicit per-call read/write classification and barriers |
| **Failure isolation** | 1 failure halts the turn | 1 failing read returns an error result while siblings still succeed |

---

## 3. The Big Picture

Never dump an assistant turn's tool calls straight into bare `asyncio.gather()`. Route them through a **partition-and-dispatch pipeline** that preserves causal order and guarantees a 1-to-1 match on every `tool_use_id`:

```mermaid
flowchart TD
    A["Assistant Message with N Tool Calls"] --> B["Classify Per Call (Safe Read vs. Unsafe Write)"]
    B --> C["Partition into Ordered Batches"]
    C --> D["Batch 1: Read-Only Fan-Out (call_1, call_2, call_3)"]
    D --> E["Run Concurrently (Semaphore + Timeout + Cancel Event)"]
    E --> F["Batch 2: Serial Write Barrier (call_4: edit_file)"]
    F --> G["Run Alone Under Exclusive Order"]
    G --> H["Batch 3: Read-Only Fan-Out (call_5, call_6)"]
    H --> I["Run Concurrently"]
    I --> J["Gather Results in Original Call Order"]
    J --> K["Verify 1-to-1 tool_use_id -> tool_result Match"]
    K --> L["Append Tool Results & Call LLM"]
```

Notice how **Batch 2 acts as a barrier**: all reads in Batch 1 finish before `edit_file` touches disk, and `edit_file` finishes before Batch 3 reads or tests the updated file.

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Single-Turn Fan-Out Across Providers

All major frontier models support emitting multiple tool calls in a single assistant response. In Anthropic's Messages API, one assistant message contains multiple `tool_use` blocks with unique `id`s:

```json
{
  "role": "assistant",
  "stop_reason": "tool_use",
  "content": [
    { "type": "tool_use", "id": "toolu_01A", "name": "read_file", "input": { "path": "src/auth.ts" } },
    { "type": "tool_use", "id": "toolu_01B", "name": "read_file", "input": { "path": "tests/auth.test.ts" } },
    { "type": "tool_use", "id": "toolu_01C", "name": "run_shell", "input": { "command": "git log -n 5 --oneline" } }
  ]
}
```

- **OpenAI:** Chat Completions returns a `tool_calls[]` array (`tool_call_id`); the Responses API returns multiple top-level `function_call` items (`call_id`).
- **Gemini:** Returns multiple `functionCall` parts in the same candidate turn.
- **Controlling fan-out:** Nudge parallelism in your system prompt (*"Emit independent file reads and searches in parallel"*), or disable it for strict step-by-step approval modes via `parallel_tool_calls: false` (OpenAI) or `disable_parallel_tool_use: true` (Anthropic).

---

### 4.2 Read-Only Concurrency vs. Mutation Ordering Hazards

**Never trust the LLM to guarantee concurrency safety.** Models routinely emit hazardous combinations in one turn:

| Hazard | Example Calls in One Turn | What Breaks If Parallelized |
| :--- | :--- | :--- |
| **Read-After-Write** | `edit_file("config.ts")` + `run_shell("npm test")` | Tests start before the edit flushes and fail on stale code. |
| **Write-Write Collision** | Two `edit_file("app.ts", ...)` calls | Both read original content; second write silently erases the first. |
| **Resource Contention** | `npm install lodash` + `npm install zod` | Both race on `package-lock.json` and corrupt `node_modules`. |
| **Approval Deadlock** | `rm -rf dist` + `git push` (both need `[y/N]`) | Two prompts fight over terminal `stdin` simultaneously. |

#### Classify Safety Per Call, Not Just Per Tool Name
Static labels (`read_file` = safe, `edit_file` = unsafe) cover most tools, but general-purpose tools like `run_shell` or `sql_query` depend on **the exact arguments**:
- `run_shell("git status")` → **read-only, safe to parallelize** (no redirects, pipes, or chaining operators like `>`, `|`, `&&`, `;`, `$(...)`).
- `run_shell("git checkout -b fix")` or `run_shell("pytest")` → **mutating or heavy side effects, serialize**.

> **Golden Rule (Fail Closed):** Default `is_concurrency_safe(call)` to `False` for unknown tools, MCP tools, or ambiguous inputs. Serializing two safe reads costs milliseconds; racing two writes corrupts the repo.

---

### 4.3 Scheduling Policies and Concurrency Caps

Once classified, harnesses schedule calls using one of three policies:

| Policy | How It Works | Trade-Off | Used By |
| :--- | :--- | :--- | :--- |
| **1. Partition-Then-Gather** | Scan calls left-to-right; group adjacent safe calls into parallel batches, and run each unsafe call alone as a serial barrier. | Dead simple (~15 lines), preserves exact model order, zero deadlock risk; reads after a write wait for the write. | Most CLI/IDE agents (e.g., Claude Code) |
| **2. Reader-Writer Lock (`RwLock`)** | Safe calls take a shared read lock; unsafe calls take an exclusive write lock (draining active readers first). | Ideal for streaming/async dispatch as blocks arrive incrementally; requires fair queuing. | Rust/Tokio engines (e.g., Codex CLI) |
| **3. Resource-Keyed DAG Lock** | Lock by canonical resource key (e.g., `realpath` of target file) so writes to *different* files run in parallel. | Maximum throughput for bulk refactoring; harder to track hidden shell side effects. | Automated batch pipelines |

**Example (Partition-Then-Gather):** `[read(a), grep(x), edit(a), read(b), read(c)]` splits into 3 ordered batches: `[read(a), grep(x)]` (parallel) → `[edit(a)]` (serial barrier) → `[read(b), read(c)]` (parallel).

**Always cap fan-out with a semaphore:** If a model requests 40 `grep` or `web_fetch` calls at once, unbounded concurrency exhausts file descriptors (`EMFILE`) or triggers `429` bans. Cap parallel batches with a semaphore (**4–10** for local tools, **3–5** for external HTTP/MCP calls).

---

### 4.4 The 1-to-1 `tool_use_id` Contract & Partial Failures

> **The 1-to-1 Contract:** If an assistant turn contains $N$ tool calls (`[id_1 ... id_N]`), the very next tool-response turn **must** contain **exactly $N$ matching results**: no missing IDs, no duplicates, and no unknown IDs. Breaking this triggers HTTP `400 Bad Request`.

Follow three rules when assembling results:
1. **Preserve original call order:** Even if call #3 finishes in 10ms and call #1 takes 400ms, emit results in `[id_1, id_2, id_3]` order for deterministic logs and stable prompt caches.
2. **Isolate partial read failures:** Wrap every tool call so it returns a `ToolResult` instead of raising, or pass `return_exceptions=True` to `asyncio.gather()` (never bare `asyncio.gather()` / JS `Promise.all()`). If `read_file("missing.py")` fails, return `{ "tool_use_id": ..., "is_error": True, "content": "Error: File not found..." }` alongside its siblings' successful results so the model sees everything at once.
3. **Sibling-skip on serial write failure:** If a mutating call fails (e.g., `edit_file` fails before a queued `run_shell("pytest")` in the same turn), skip remaining queued calls and emit synthetic `is_error: true` results (`"Skipped because earlier mutating call toolu_02A failed"`) so the 1-to-1 contract stays intact.

---

### 4.5 Timeouts & Cancellation Across Concurrent Tools

Manage **two distinct clocks** during parallel dispatch:
1. **Per-tool timeout:** Each tool gets a sensible deadline (`read_file`: 5s, `grep`: 15s, `run_shell`: 120s). One slow tool times out cleanly without killing fast siblings.
2. **User cancellation (`asyncio.Event`):** Pressing `Ctrl+C` sets a shared `cancel_event`, signaling **every** in-flight tool immediately. Racing each tool task against `cancel_event.wait()` inside `asyncio.wait(..., timeout=timeout_sec)` combines both clocks cleanly.

> **Subprocess trap:** Cancelling an `asyncio.Task` does **not** automatically kill spawned OS subprocesses (`rg`, `pytest`, `npm`). Hook the cancellation handler to send `SIGTERM` (then `SIGKILL`) to the child process group (Chapter 17).

---

## 5. How Real Harnesses Do It

- **Claude Code:** Evaluates `isConcurrencySafe(input)` per call (failing closed on malformed inputs) and partitions turns into contiguous parallel-read and serial-write batches with strict 1-to-1 `tool_result` matching.
- **OpenAI Codex CLI (`codex-rs`):** Pairs Tokio's `RwLock` (shared read / exclusive write) with `FuturesOrdered` so out-of-order async completions still emit results in exact requested order.
- **Gemini CLI:** Routes calls through `CoreToolScheduler` with per-call statuses (`validating`, `awaiting_approval`, `executing`, `success`/`error`/`cancelled`) so TUI spinners and approval prompts stay coordinated.
- **Aider:** Applies search/replace edits sequentially in deterministic file order, showing that true async concurrency only pays off for external I/O-bound reads, searches, and MCP calls.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Using bare `asyncio.gather()` (or JS `Promise.all()`) | Catch errors inside each tool wrapper (or pass `return_exceptions=True`) so every `tool_use_id` resolves to a `ToolResult`. |
| Dispatching streaming tools before JSON finishes | Wait for `content_block_stop` (complete validated arguments) before executing; only overlap reads if gated by an `RwLock`. |
| Unbounded fan-out (40+ parallel calls) | Bound every parallel batch with a semaphore (`max_concurrency = 4..10`). |
| Interleaved `stdout` logs and `[y/N]` prompts | Capture tool output in per-`tool_use_id` buffers and serialize all human approval prompts through one UI queue. |
| Uncanonicalized paths in per-file locks | Resolve `realpath` before locking (`./a.ts` vs `src/../a.ts`), or use simple partition-then-gather serialization for all writes. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python (`asyncio`) Parallel Tool Dispatcher** implementing per-call safety classification, Partition-Then-Gather batching, semaphore capping, per-tool timeouts, shared user cancellation, sibling-skip on write failure, and exact original-order 1-to-1 `tool_use_id` matching.

```python
import asyncio
from dataclasses import dataclass
from typing import Any, Awaitable, Callable


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any]


@dataclass(frozen=True)
class ToolResult:
    tool_use_id: str
    content: str
    is_error: bool = False


def is_concurrency_safe(call: ToolCall) -> bool:
    """Classify safety per call; fail closed (False = serial) whenever unsure."""
    if call.name in {"read_file", "grep", "glob", "list_dir"}:
        return True
    if call.name == "run_shell":
        cmd = str(call.arguments.get("command", "")).strip()
        if any(op in cmd for op in (">", "|", "&&", "||", ";", "$(", "`")):
            return False
        return cmd in {"git status", "pwd", "ls"} or cmd.startswith(("git log ", "git diff "))
    return False


def partition_batches(calls: list[ToolCall]) -> list[tuple[bool, list[ToolCall]]]:
    """Group consecutive safe calls into parallel batches; isolate unsafe calls alone."""
    batches: list[tuple[bool, list[ToolCall]]] = []
    for call in calls:
        safe = is_concurrency_safe(call)
        if safe and batches and batches[-1][0]:
            batches[-1][1].append(call)
        else:
            batches.append((safe, [call]))
    return batches


async def run_one(
    call: ToolCall,
    executor: Callable[[ToolCall], Awaitable[str]],
    timeout_sec: float,
    cancel_event: asyncio.Event,
) -> ToolResult:
    """Run one tool with timeout + cancellation; never raises an unhandled exception."""
    if cancel_event.is_set():
        return ToolResult(call.id, "Cancelled before start.", is_error=True)

    tool_task = asyncio.create_task(executor(call))
    cancel_task = asyncio.create_task(cancel_event.wait())
    try:
        done, pending = await asyncio.wait(
            {tool_task, cancel_task}, timeout=timeout_sec, return_when=asyncio.FIRST_COMPLETED
        )
        for task in pending:
            task.cancel()
        if not done:
            return ToolResult(call.id, f"Error: '{call.name}' timed out after {timeout_sec}s.", True)
        if cancel_task in done and cancel_event.is_set():
            return ToolResult(call.id, "Error: Cancelled by user.", True)
        return ToolResult(call.id, tool_task.result(), is_error=False)
    except Exception as exc:
        return ToolResult(call.id, f"Error executing '{call.name}': {exc}", is_error=True)


async def dispatch_tool_calls(
    calls: list[ToolCall],
    executor: Callable[[ToolCall], Awaitable[str]],
    max_concurrency: int = 5,
    timeout_sec: float = 10.0,
    cancel_event: asyncio.Event | None = None,
) -> list[ToolResult]:
    """Execute tool calls safely and return 1-to-1 results in exact original order."""
    cancel = cancel_event or asyncio.Event()
    sem = asyncio.Semaphore(max_concurrency)
    results: dict[str, ToolResult] = {}
    failed_write: str | None = None

    async def bounded(call: ToolCall) -> ToolResult:
        async with sem:
            return await run_one(call, executor, timeout_sec, cancel)

    for is_parallel, batch in partition_batches(calls):
        if failed_write:
            for c in batch:
                results[c.id] = ToolResult(c.id, f"Skipped after write failure ({failed_write}).", True)
            continue
        if is_parallel:
            for res in await asyncio.gather(*(bounded(c) for c in batch)):
                results[res.tool_use_id] = res
        else:
            call = batch[0]  # Serial barrier (always length 1)
            res = await run_one(call, executor, timeout_sec, cancel)
            results[call.id] = res
            if res.is_error:
                failed_write = f"{call.id}:{call.name}"

    return [results[c.id] for c in calls]
```

**Try extending this:** Trigger `cancel_event.set()` mid-batch or simulate a failing `edit_file` and verify that every single `tool_use_id` still returns a cleanly ordered `ToolResult`.

---

## 8. Key Takeaways & Quick Self-Check

- **Parallel tool calling multiplies speed and saves tokens:** Batching independent reads into one turn cuts redundant LLM round trips and prompt re-reads.
- **Classify safety per call and fail closed:** Tools like `read_file` are always safe; tools like `run_shell` depend on their exact arguments. When uncertain, serialize.
- **Use barriers between reads and writes:** Partition-Then-Gather batching or `RwLock` guarantees writes never race with reads or other writes.
- **Enforce the 1-to-1 ID contract in original order:** Every `tool_use_id` must receive a matching `tool_result` (even on errors, timeouts, cancellations, or skipped siblings).
- **Bound concurrency and kill subprocesses on cancel:** Cap fan-out with a semaphore and propagate abort signals down to OS child process groups.

### Quick Self-Check

**1. An LLM emits `[read_file("a.py"), edit_file("a.py"), read_file("a.py")]` in one turn. Why is it a bug to run both `read_file` calls in one parallel batch before `edit_file`?**
<details>
<summary>Show Answer</summary>

Reordering the third call ahead of the second violates **causal order** (Read-After-Write). The model requested the second `read_file("a.py")` *after* `edit_file("a.py")` to verify its edit. Partition-Then-Gather preserves exact order by slicing this into 3 batches: `[read_file]` → `[edit_file]` → `[read_file]`.
</details>

**2. Why is bare `asyncio.gather()` (without `return_exceptions=True` or per-call error handling) dangerous for running parallel tool calls?**
<details>
<summary>Show Answer</summary>

Bare `asyncio.gather()` raises as soon as *any single* tool fails, discarding sibling results and making it easy to drop required `tool_result` blocks. Wrap every tool call in a `try/except` that always returns a `ToolResult` (or pass `return_exceptions=True`).
</details>

**3. Why should a harness evaluate concurrency safety per call (`is_concurrency_safe(call)`) instead of only per tool name?**
<details>
<summary>Show Answer</summary>

General-purpose tools like `run_shell` or `sql_query` can run either harmless read-only inspections (`git status`, `SELECT ...`) or destructive mutations (`rm -rf`, `DROP TABLE`, `npm install`). Per-call inspection parallelizes safe commands while serializing anything potentially mutating or ambiguous.
</details>

**4. Suppose a user presses Ctrl+C while 4 parallel read tools are running. What two things must your harness do before the next turn?**
<details>
<summary>Show Answer</summary>

First, propagate cancellation to every in-flight task **and kill any spawned OS child processes** so nothing hangs in the background. Second, preserve conversation validity by either emitting matching cancelled `tool_result` blocks for all 4 `tool_use_id`s or cleanly removing the incomplete assistant turn before persisting history.
</details>

---

[← 03. Tool Schema Design & Structured Outputs](./03-tool-schema-design-and-structured-outputs.md) | [Table of Contents](../README.md) | [05. Error Recovery, Retries & Infinite-Loop Detection →](./05-error-recovery-retries-and-infinite-loop-detection.md)
