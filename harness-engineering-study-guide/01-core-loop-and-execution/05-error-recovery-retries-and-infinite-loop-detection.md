> **Module 1: Core Loop & Execution** | Prerequisites: Chapters 01–04 | Reading Time: ~12 min
>
> [← 04. Parallel Tool Calling](./04-parallel-tool-calling.md) | [Table of Contents](../README.md) | [06. Session & Turn State Machines →](./06-session-and-turn-state-machines.md)

# 05. Error Recovery, Retries & Infinite-Loop Detection

Every demo agent looks great on the happy path. Real engineering is rarely the happy path: APIs return `429 Too Many Requests` or `529 Overloaded`, streams drop mid-reply, patches fail to match, or the model gets stuck running the same broken command 20 times in a row.

A resilient harness separates **infrastructure blips** (retry quietly), **tool errors** (return actionable clues so the model adapts), and **doom loops** (nudge softly, then trip a circuit breaker).

---

## 1. The Simple Idea: Three Kinds of GPS Trouble

Driving with GPS navigation, three completely different problems can occur:
1. **Cell signal drops for 5 seconds (Infrastructure Error):** Nothing is wrong with your route; wait briefly and reconnect.
2. **A road is closed for construction (Tool Error):** Reconnecting won't remove a barrier; tell the GPS the road is blocked so it **reroutes**.
3. **The GPS keeps saying "Turn left on Main Street" three times after you reported it closed (Doom Loop):** Stop obeying blindly and escalate to a human or switch strategy.

**What breaks if you treat all errors the same?**
- **Crashing on the first error:** One temporary `503` or `FileNotFoundError` kills a 30-minute session.
- **Retrying everything blindly:** Retrying `400 Bad Request` or a failing test burns money without changing the outcome.
- **No loop detection:** An unattended agent circles the same failing edit overnight, burning \$15–\$50 in tokens.

---

## 2. Why This Matters in a Real Agent Harness

- **Compounding failure math:** A 40-turn task makes ~100 total API and tool calls. Even at 98% reliability per call, the chance of *zero* errors is only $0.98^{100} \approx 13\%$. Without recovery, 87% of long tasks crash.
- **One-turn self-healing:** Converting tool failures (wrong path, bad diff, failed test) into clear feedback lets frontier models self-correct within 1–2 turns.
- **Cost protection:** Every loop spin re-sends a growing 50k–100k token context window; deterministic circuit breakers stop runaway spend immediately.

---

## 3. The Big Picture

Route every failure through a clear decision tree separating **provider/network errors** (handled outside chat history), **tool errors** (fed into `tool_result`), and **behavioral loops** (caught by the loop detector):

```mermaid
flowchart TD
    A["Error or Tool Call Occurs"] --> B{"Where did it happen?"}
    B -- "LLM API / Network" --> C{"Error Class?"}
    C -- "Transient: 429, 500, 502, 503, 529, Timeout" --> D["Exponential Backoff + Jitter (Honor Retry-After)"]
    D --> E{"Retries Left?"}
    E -- "Yes" --> F["Retry Same API Request (Keep History Clean)"]
    E -- "No" --> G["Failover Model or Escalate to Human"]
    C -- "Permanent: 400, 401, 403, Context Too Long" --> H["Do NOT Blindly Retry (Compact or Surface Error)"]

    B -- "Tool Execution" --> I["Format Actionable Error in tool_result (is_error: true)"]
    I --> J["Run Loop Detector on Recent History"]
    J --> K{"Doom Loop Detected?"}
    K -- "No" --> L["Return Error to LLM for Self-Correction"]
    K -- "Soft Threshold (e.g. 3x)" --> M["Inject Corrective Nudge Message"]
    K -- "Hard Threshold (e.g. 5x) or Circuit Open" --> N["Pause Loop & Escalate to Human"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Two Distinct Error Classes: Infrastructure vs. Tool Execution

Never catch everything in one `except Exception:` block:

| Property | Class 1: Infrastructure Errors | Class 2: Tool Execution Errors |
| :--- | :--- | :--- |
| **Examples** | HTTP `429`, `500/502/503`, `529`, DNS/TCP reset, stream idle timeout. | `FileNotFoundError`, patch mismatch, `pytest` exit 1, bad JSON args, permission denied. |
| **Enter chat history?** | **NO.** Never pollute LLM context with `"HTTP 503"`. | **YES.** Return inside `tool_result` (`is_error: true`) so the model adapts. |
| **Harness action** | Retry silently with backoff + jitter (or fail over to backup model). | Do **not** blindly retry the same call; return actionable guidance to the model. |

**Non-retryable API errors:** Fail fast on `401`/`403` (bad key/permissions); on `400 Context Length Exceeded`, trigger **compaction** (Chapter 10) before retrying; on `400` orphan `tool_use`, repair conversation history (Chapter 06).

---

### 4.2 Exponential Backoff, Full Jitter & Mid-Stream Disconnects

When an API returns `429` or `529`, retrying immediately creates a retry storm, and fixed schedules (`1s, 2s, 4s`) cause synchronized waves (**Thundering Herd**). Combine three defenses:

1. **Exponential backoff with a ceiling:** Double the cap per attempt (`1s → 2s → 4s → 8s → 16s`), capped at `max_delay` (e.g., `60s`).
2. **Full jitter:** Sleep a random uniform value in `[0, exp_ceiling]` to smooth out client retries.
3. **Honor `Retry-After`:** Respect server `Retry-After` headers (seconds or HTTP date) when larger than your jittered delay, still bounded by `max_delay`.

**Mid-stream disconnects:** If an SSE stream dies after 100 tokens before any tool runs, **discard the partial assistant turn** (never save half-formed JSON to history) and retry cleanly. Also set your per-chunk **stream idle timeout** conservatively (**60–90s**): reasoning models often pause 15–30s while thinking before sending the next chunk.

---

### 4.3 Turning Tool Errors into Actionable Feedback

Treat every tool error as a micro-prompt guiding the model's next move: state **what failed**, include the **highest-signal evidence** (trimmed so it doesn't flood context), and suggest the **concrete next step**.

| Scenario | Bad Error | Actionable Error (1-Turn Recovery) |
| :--- | :--- | :--- |
| **Missing file** | `ENOENT` | `File 'src/auth.py' not found. Nearby in 'src/': ['auth_service.py', 'oauth.py']. Use one of these or run glob.` |
| **Failed edit** | `old_string not found` | `Target block not found in src/app.ts. Nearest match around lines 42-50 (2-space indent). Re-read lines 35-60 before retrying.` |
| **Shell timeout** | `Process killed` | `Command 'pytest' timed out after 60s. Last 20 lines: [...]. Run a narrower test file or check for interactive prompts.` |
| **Truncated args** | `KeyError: 'content'` | `write_file received empty args (likely truncated). Split into smaller edits with required 'path' and 'content'.` |

---

### 4.4 Detecting Doom Loops

A **doom loop** occurs when nothing is crashing, yet the agent makes zero forward progress (due to in-context tunnel vision, noisy repeated state dumps, or repeated stream truncation). Catch all **four shapes**:

| Loop Pattern | Example | Deterministic Detection |
| :--- | :--- | :--- |
| **1. Identical repeat** | `edit_file(X)` fails 3x in a row | Hash `(tool_name, canonical_sorted_json(args))`, **never `tool_use_id`** (which changes every retry!). Flag at 3 consecutive repeats. |
| **2. Oscillating cycle (`A → B → A → B`)** | Edit A breaks test 2 → Edit B breaks test 1 → Edit A again | Track a sliding window (~12 calls) and detect period-2/3 cycles or a file reverting to an earlier SHA-256 hash. |
| **3. Identical error thrashing** | Slight command tweaks hitting the exact same `ModuleNotFoundError` 4x | Normalize & hash error output (strip timestamps/PIDs); flag 4+ identical error hashes without a successful step. |
| **4. Degenerate text loop** | Model repeats the same sentence endlessly mid-stream | Track sliding ~50-char chunk hashes during streaming; abort if a chunk repeats 10+ times. |

---

### 4.5 Three-Tier Escalation: Nudge → Circuit Breaker → Human

Don't hard-crash on the first repeat; escalate cleanly in three tiers:

1. **Tier 1: Soft Nudge (e.g., at 3 repeats):** Keep the loop running one more turn, but inject a crisp harness warning right after the tool result telling the model to stop repeating the same call, re-inspect the file, explain why earlier tries failed, and switch strategy. This breaks tunnel vision surprisingly often.
2. **Tier 2: Circuit Breaker + Global Rails (e.g., at 5 repeats):** Short-circuit the repeated tool call (refuse execution and return a hard error `tool_result`) so you don't hammer a broken tool or mutate disk again. Always pair heuristic detectors with hard global ceilings: `max_turns` (`30–100`), `max_consecutive_tool_errors` (e.g., `8`), and `max_session_cost_usd`.
3. **Tier 3: Graceful Human Escalation:** Stop cleanly and hand back a short summary: what the agent tried, what loop tripped the breaker, which files were modified so far, and clear options to steer, continue, or undo.

---

## 5. How Real Harnesses Do It

- **Gemini CLI:** Runs a dedicated `LoopDetectionService` combining consecutive tool-call hashing, streaming text-repetition detection, and higher-level progress checks to halt runaway turns cleanly.
- **OpenCode:** Models `doom_loop` as a first-class permission rule (default `"ask"`), pausing after 3 identical tool calls so the human decides whether to steer or allow continuing.
- **SWE-agent:** Combines actionable parser/linter error messages with hard autonomous caps (`per_instance_cost_limit`, `per_instance_call_limit`, consecutive format-error limits).
- **Claude Code & Codex CLI:** Isolate transport retries (exponential backoff + jitter + `Retry-After`) below the conversation layer so `429`/`529` hiccups never pollute chat history, while surfacing structured tool diagnostics upward.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Hashing `tool_use_id` (misses loops) or hashing only `tool_name` (false positives on paginated reads) | Hash `(tool_name, canonical_sorted_json(arguments))` and exclude metadata IDs/timestamps. |
| Checking adjacent items in raw `messages[]` (blinded by interleaved prose thoughts) | Maintain a dedicated tool-call history ring buffer separate from text blocks. |
| Counting `429` retries as tool errors or appending `429` into chat history | Keep infrastructure retry counters completely isolated in the HTTP client layer. |
| Auto-retrying non-idempotent side effects on timeout (duplicate Slack/Jira posts) | Never auto-retry mutating external tools without an idempotency key; surface the timeout to the model or user. |
| Flagging legitimate `edit → pytest → edit → pytest` progress as a loop | Require repeats to be consecutive without intervening mutations, or require an unchanged error hash. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python** module implementing both halves of this chapter: (1) full-jitter exponential backoff respecting `Retry-After` for transient provider errors, and (2) a `LoopDetector` catching consecutive repeats, `A → B → A → B` oscillations, and identical-error thrashing with tiered `ALLOW` / `NUDGE` / `BREAK` verdicts.

```python
import asyncio
import hashlib
import json
import random
from collections import deque
from dataclasses import dataclass
from enum import Enum
from typing import Any, Awaitable, Callable

RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504, 529}


class ProviderError(Exception):
    def __init__(self, status_code: int, message: str, retry_after: str | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after = retry_after


async def call_llm_with_retry(
    request_fn: Callable[[], Awaitable[Any]],
    max_attempts: int = 5,
    base_delay: float = 1.0,
    max_delay: float = 30.0,
) -> Any:
    """Retry transient infrastructure errors silently with full-jitter backoff."""
    for attempt in range(max_attempts):
        try:
            return await request_fn()
        except ProviderError as err:
            if err.status_code not in RETRYABLE_STATUS or attempt == max_attempts - 1:
                raise
            delay = random.uniform(0.0, min(max_delay, base_delay * (2 ** attempt)))
            if err.retry_after:
                try:
                    delay = min(max_delay, max(delay, float(err.retry_after)))
                except ValueError:
                    pass
            await asyncio.sleep(delay)
        except (asyncio.TimeoutError, ConnectionError):
            if attempt == max_attempts - 1:
                raise
            await asyncio.sleep(random.uniform(0.0, min(max_delay, base_delay * (2 ** attempt))))


class LoopAction(str, Enum):
    ALLOW = "allow"
    NUDGE = "nudge"   # Inject corrective guidance into the conversation
    BREAK = "break"   # Trip circuit breaker & escalate to human


@dataclass(frozen=True)
class LoopVerdict:
    action: LoopAction
    reason: str = ""
    nudge_message: str = ""


class LoopDetector:
    """Catches identical repeats, A->B->A->B oscillation, and same-error thrashing."""

    def __init__(self, window: int = 12, nudge_at: int = 3, break_at: int = 5) -> None:
        self.nudge_at = nudge_at
        self.break_at = break_at
        self._calls: deque[str] = deque(maxlen=window)
        self._errors: deque[str] = deque(maxlen=window)

    @staticmethod
    def _hash(payload: str) -> str:
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]

    def _trailing_streak(self, items: deque[str], target: str) -> int:
        streak = 0
        for item in reversed(items):
            if item == target:
                streak += 1
            else:
                break
        return streak

    def record_call(self, tool_name: str, arguments: dict[str, Any]) -> LoopVerdict:
        # Canonical sorted JSON ignores whitespace/key order and excludes tool_use_id
        sig = self._hash(json.dumps({"t": tool_name, "a": arguments}, sort_keys=True))
        self._calls.append(sig)

        streak = self._trailing_streak(self._calls, sig)
        if streak >= self.break_at:
            return LoopVerdict(LoopAction.BREAK, f"'{tool_name}' repeated {streak}x consecutively.")
        if streak == self.nudge_at:
            return LoopVerdict(
                LoopAction.NUDGE,
                f"Consecutive repeat ({streak}x) of '{tool_name}'.",
                f"[HARNESS WARNING] You called `{tool_name}` identically {streak} times. "
                "Stop repeating it, re-inspect state, and try a different approach.",
            )

        sigs = list(self._calls)
        if len(sigs) >= 6 and sigs[-1] != sigs[-2] and sigs[-6:] == [sigs[-2], sigs[-1]] * 3:
            return LoopVerdict(LoopAction.BREAK, "A -> B -> A -> B oscillation across 6 calls.")
        if len(sigs) >= 4 and sigs[-1] != sigs[-2] and sigs[-4:] == [sigs[-2], sigs[-1]] * 2:
            return LoopVerdict(
                LoopAction.NUDGE,
                "Potential A -> B -> A -> B cycle.",
                "[HARNESS WARNING] You are oscillating between two calls. Pause and rethink.",
            )
        return LoopVerdict(LoopAction.ALLOW)

    def record_result(self, is_error: bool, content: str) -> LoopVerdict:
        if not is_error:
            self._errors.clear()  # Real progress resets the error-thrash streak
            return LoopVerdict(LoopAction.ALLOW)

        err_sig = self._hash(" ".join(content.strip().lower().split())[:200])
        self._errors.append(err_sig)
        streak = self._trailing_streak(self._errors, err_sig)
        if streak >= self.break_at:
            return LoopVerdict(LoopAction.BREAK, f"Same error repeated {streak}x without progress.")
        if streak == self.nudge_at:
            return LoopVerdict(
                LoopAction.NUDGE,
                f"Same error repeated {streak}x.",
                "[HARNESS WARNING] Last 3 calls hit the exact same error. Question your assumption.",
            )
        return LoopVerdict(LoopAction.ALLOW)
```

**Try extending this:** Track file SHA-256 hashes after each `edit_file` to catch subtle code flip-flops where diff arguments change slightly, or connect `LoopAction.BREAK` to a human-approval prompt like OpenCode's `doom_loop: "ask"`.

---

## 8. Key Takeaways & Quick Self-Check

- **Separate infrastructure errors from tool errors:** Retry transient network/provider failures (`429`, `500`, `503`, `529`, timeouts) silently outside chat history; return tool errors in `tool_result` so the LLM adapts.
- **Use exponential backoff + full jitter + `Retry-After`:** Jitter prevents thundering herds, ceilings prevent infinite waits, and conservative stream idle timeouts (60–90s) protect thinking models.
- **Write tool errors as micro-prompts:** State what failed, include high-signal evidence, and give a concrete next step.
- **Detect multiple loop shapes:** Hash normalized `(tool_name, arguments)` (never `tool_use_id`) to catch consecutive repeats, `A → B → A → B` oscillations, and same-error thrashing.
- **Escalate in tiers:** Soft nudge first to break tunnel vision, then deterministic circuit breaker + global budget caps and clean human escalation.

### Quick Self-Check

**1. Your agent hits an HTTP `429 Too Many Requests` from the LLM API. Should you append `"Error 429: Rate limit hit"` as a message in the conversation history so the model knows what happened?**
<details>
<summary>Show Answer</summary>

**No!** HTTP `429` is a transient infrastructure error: the model cannot fix a provider rate limit, and injecting transport noise wastes tokens, breaks prompt-cache prefixes, and confuses the model. Retry silently in the transport layer using exponential backoff with jitter and `Retry-After`.
</details>

**2. Why does adding random "jitter" to exponential backoff matter when retrying LLM APIs?**
<details>
<summary>Show Answer</summary>

Without jitter, all clients that failed during a brief outage sleep for the exact same intervals (`1s`, `2s`, `4s`) and slam the recovering API in synchronized waves (the **Thundering Herd** problem), causing cascading `429`/`529` failures. Full jitter spreads retries smoothly across time.
</details>

**3. Why does a loop detector that simply checks "were the last 3 tool calls identical?" fail on real coding agents, and what are two ways it fails?**
<details>
<summary>Show Answer</summary>

It fails in two directions:
- **False negatives:** It misses `A → B → A → B` oscillating cycles (edit → test → revert → test) and error thrashing where the model tweaks one argument while hitting the exact same error.
- **False positives:** Ignoring intervening mutations or changing errors can falsely flag an agent running `pytest` three times while legitimately fixing three different bugs one by one.
</details>

**4. Why is a soft "nudge injection" before a hard circuit breaker so effective?**
<details>
<summary>Show Answer</summary>

LLMs suffer from in-context tunnel vision: seeing repeated failed attempts in recent turns biases them to repeat the pattern. Injecting a clear harness warning breaks that pattern and prompts the model to step back, inspect reality, and try a genuinely different strategy, often recovering without human intervention.
</details>

---

[← 04. Parallel Tool Calling](./04-parallel-tool-calling.md) | [Table of Contents](../README.md) | [06. Session & Turn State Machines →](./06-session-and-turn-state-machines.md)
