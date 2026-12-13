> **Module 2: Context & Memory** | Prerequisites: Chapter 07 | Reading Time: ~13 min
>
> [← 07. System Prompt Assembly & Instruction Hierarchy](./07-system-prompt-assembly-and-instruction-hierarchy.md) | [Table of Contents](../README.md) | [09. Context Window Budgeting →](./09-context-window-budgeting.md)

# 08. Prompt Caching & Prefix Stability

If one single engineering concept separates an affordable, snappy coding agent from one that feels sluggish and burns \$50 in an afternoon, it is **Prompt Caching**. Because LLMs are stateless (Ch. 01), a 30-step bug fix resends the same system prompt, tool schemas, and early file reads 30 times over. This chapter covers how KV caching works under the hood, how Anthropic, OpenAI, and Google implement it, and the prefix-stability rules that keep hit rates above 90%.

---

## 1. The Simple Idea: Re-Reading a 500-Page Book Every Night

Imagine reading a 500-page book one page per night:
- **Without Prompt Caching:** On Night 2 you have amnesia and re-read Pages 1–2; on Night 300 you re-read Pages 1–299 just to understand Page 300 (125,250 pages read instead of 500!).
- **With Prompt Caching:** You store your mental notes for Pages 1–299 in a locker and only read Page 300.
- **The Prefix Stability catch:** The locker only works if Pages 1–299 are **word-for-word identical**. Change one timestamp on Page 1 and every saved note after it becomes invalid, forcing a full re-read from scratch.

---

## 2. Why This Matters in a Real Agent Harness

Because conversation history grows each turn, uncached input tokens grow **quadratically** ($O(N^2)$). Take a 30-turn coding session starting at **15,000 base tokens** (system + tools + `AGENTS.md`) and adding **2,000 tokens/turn** → **1,380,000 total input tokens** sent (for only 75,000 unique tokens), at \$3.00/M base input (0.1x cache read, 1.25x cache write):

| Scenario | Uncached Input | Cached Read | Input Cost | Turn-30 TTFT |
| :--- | :---: | :---: | :---: | :---: |
| **No Caching / Cache-Busted Every Turn** | 1,380,000 | 0 | **\$4.14** | ~6–12s (full 75k prefill) |
| **Cache-Stable Harness (~94% Hit Rate)** | ~75,000 (writes) | ~1,305,000 (0.1x) | **\$0.67** | ~0.8–1.5s (only 2k new!) |

That is an **84% cost drop** and **~80% faster TTFT** from the exact same model. The Manus team famously called **KV-cache hit rate the single most important production metric for an AI agent**.

---

## 3. The Big Picture

See how a single changed token in the System Prompt busts everything after it:

<!-- visual:prompt-cache-prefix -->
```mermaid
flowchart TD
    subgraph T1["Turn 1: Cold Start -> Cache Write (Compute & Cache 1.25x or 1.0x)"]
        direction LR
        T1A["Tools"] --> T1B["System Prompt"] --> T1C["AGENTS.md"] --> T1D["User Msg 1"]
    end
    subgraph T2["Turn 2: Cache-Stable Append -> 90%+ Cache Hit!"]
        direction LR
        T2A["Cached Prefix (Instant Cache Read 0.1x)\nTools + System Prompt + AGENTS.md + User Msg 1"] --> T2B["New Tail (Compute New)\nAsst 1 + Tool Res 1"]
    end
    subgraph T3["Turn 3: CACHE BUST (Live timestamp changed in System Prompt)"]
        direction LR
        T3A["Tools\n(CACHE HIT)"] --> T3B["System Prompt*\n(1 Token Changed!)"] --> T3C["AGENTS.md .. Asst 2\n(FULL CACHE MISS - Recompute Everything)"]
    end
    T1 --> T2 --> T3
```

Follow **The Golden Rule of Prefix Stability**, ordered strictly from *least* to *most* frequently changing:

```mermaid
flowchart LR
    T["1. Tool Schemas (Sorted, Frozen)"] --> S["2. Base System Prompt (Frozen)"]
    S --> R["3. Repo Rules (AGENTS.md / CLAUDE.md)"]
    R --> H["4. Conversation History (Append-Only)"]
    H --> D["5. Dynamic Tail (Latest Turn + Reminders)"]
```

---

## 4. Deep Dive

### 4.1 How KV Caching Works Intuitively

An LLM call has two phases:
1. **Prefill (Reading):** Processes all input tokens in parallel to compute **Key ($K$)** and **Value ($V$)** matrices at every layer. Heavy GPU compute drives TTFT.
2. **Decode (Writing):** Generates output tokens one by one while attending back to stored KV states.

Because decoder-only Transformers use **causal attention** (Token #50 only attends backward to #1–#49, never forward to #51):
- If Request B starts with the **exact same 20,000 tokens** as Request A, their KV tensors are mathematically identical and loaded straight from GPU/host memory.
- If **one token** changes at position #100 (`"14:01"` → `"14:02"`), every token from #100 to #20,000 depends on it and suffers a cascading cache miss.

---

### 4.2 Provider Prompt Caching Mechanics (2025–2026)

| Feature | Anthropic (Claude) | OpenAI (GPT / Codex) | Google (Gemini API) |
| :--- | :--- | :--- | :--- |
| **Activation** | Opt-in `cache_control` (up to **4 breakpoints**, or top-level automatic moving tail breakpoint) | **Automatic** on eligible requests (no markers needed) | **Implicit (Automatic)** on Gemini 2.5+; **Explicit** `cachedContents` API also available |
| **Min Prefix** | Model-dependent (typically **1,024–2,048** tokens; some tiers 512–1,024) | **1,024 tokens**, cached in **128-token** steps | Typically **1,024–4,096** tokens (implicit) |
| **Read Discount** | **90% off** (0.1x base input) | **50%–90% off** by model family | **75%–90%+ off** (90% on Gemini 2.5+) |
| **Write / Storage** | **1.25x** (5m TTL) or **2.0x** (1h TTL); zero storage fee | **No write premium** (1.0x), zero storage fee | Implicit: 1.0x, no storage fee. Explicit: hourly storage fee |
| **TTL** | **5 min** default or **1 hour** (`"ttl": "1h"`); **free refresh** on hit | ~5–10 min inactivity (up to ~1h off-peak); optional `prompt_cache_retention` up to 24h | Implicit: server-managed. Explicit: configurable (default 1h) |
| **Evaluation / Routing** | Strict order: `tools` → `system` → `messages` | Sticky routing via `prompt_cache_key` (e.g., session hash) | Implicit best-effort across replicas; explicit pins named resource |

**Anthropic 3-Breakpoint Pattern & Break-Even Math:**
Place `"cache_control": {"type": "ephemeral"}` at (1) the last tool in `tools[]`, (2) the end of `system`, and (3) a rolling breakpoint on the latest message (removing the previous rolling marker to stay within 4 breakpoints, or using top-level automatic `cache_control`). Anchoring `tools` + `system` keeps them cached even after history compaction.
- **5m TTL** (1.25x write, 0.1x read): `+0.25x` extra on Turn 1 vs. `0.90x` saved on Turn 2 → breaks even on **Turn 2**.
- **1h TTL** (2.0x write, 0.1x read): `+1.00x` extra on Turn 1 → breaks even after **2 hits**, paying off massively when humans pause 10–30 minutes between turns.

**OpenAI Sticky Routing:** Because KV caches live on specific GPU replicas, pass a deterministic **`prompt_cache_key`** (e.g., hash of `session_id`) so sequential turns route to the same warm pool, optionally paired with `prompt_cache_retention: "24h"`.

---

### 4.3 The 5 Prefix Zones & The 7 Common Cache-Busters

Keep your prompt strictly ordered in 5 zones: (1) **Sorted, frozen `tools[]`** (`sort_keys=True`), (2) **Frozen `system`/`developer` prompt** (`YYYY-MM-DD` date only), (3) **Frozen root repo rules**, (4) **Append-only conversation history** (never edit in place), and (5) **Volatile tail** (new turn + `<system-reminder>`).

Almost every surprise 0% cache hit comes from one of these **7 cache-busters**:

| # | Cache-Buster | Why It Breaks Cache | Fix |
| :--- | :--- | :--- | :--- |
| **1** | **Live timestamps in `system`** (`14:32:07`) | Changes every second, busting everything after it. | Put `date: YYYY-MM-DD` in `system`; exact timestamps only at tail if needed. |
| **2** | **Non-deterministic tool ordering** | Unsorted sets/maps or async MCP arrivals shuffle `tools[]` at position #0. | Sort all tools alphabetically by name and serialize schemas with `sort_keys=True`. |
| **3** | **Adding/removing tools mid-session** (e.g., Plan Mode) | Mutating `tools[]` at #0 busts the entire system prompt and history! | Keep `tools[]` static; enforce Plan Mode via tail `<system-reminder>` + deterministic tool gate. |
| **4** | **Editing older messages in place** | Rewriting Turn 3's file read or retroactively stripping blocks shifts earlier tokens. | Treat history as append-only; append fresh reads at the tail instead of editing old turns. |
| **5** | **Per-turn sliding window (`messages.pop(1)`)** | Dropping 1 message every turn shifts the prefix on **every turn** → **0% hit rate forever**. | Batch-compact infrequently with hysteresis (85% → 35%, Ch. 09–10). |
| **6** | **Dynamic state in `system`** | Injecting live `git status`, open tabs, or token counters into `system`. | Append live state as compact `<system-reminder>` blocks on the latest `user` message. |
| **7** | **Random IDs / unsorted metadata** | Embedding `request_id: uuid4()` or unsorted dicts in system XML. | Keep request IDs in HTTP headers (`X-Request-Id`), never inside prompt text. |

---

### 4.4 Designing Cache-Aware Harnesses

1. **Snapshot prefix immutably at session start:** Separate live UI session state (git branch, checklist, elapsed time) from the frozen wire prefix (`_frozen_tools`, `_frozen_system`).
2. **Monitor Cache Hit Ratio like an SLA:** Normalize each provider's `usage` fields:
   - **Anthropic:** `input_tokens` counts *only* uncached tokens! Total input = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
   - **OpenAI:** `prompt_tokens_details.cached_tokens` (or `input_tokens_details.cached_tokens` on Responses) is already included inside total `prompt_tokens`/`input_tokens`.
   - **Gemini:** `usageMetadata.cachedContentTokenCount` is already included inside `promptTokenCount`.

   $$\text{Cache Hit Ratio} = \frac{\text{cached\_read\_tokens}}{\text{total\_input\_tokens}}$$

   Healthy multi-turn sessions sustain **85%–97%** hits on Turns 2..$N$; an unexpected drop to 0% without compaction signals a cache-busting bug.
3. **Unit-test prefix stability:** Serialize Turn 1 and Turn 2 payloads and assert `turn2_serialized.startswith(turn1_prefix)`.

---

## 5. How Real Harnesses Do It

- **Claude Code:** Keeps `system` and `tools` frozen across turns, delivers Plan Mode switches, todo updates, and lazy subdir rules via tail `<system-reminder>` tags, uses `cache_control` breakpoints, and tracks cache write/read costs in `/cost`.
- **OpenAI Codex CLI:** Sends a stable session-derived `prompt_cache_key` for warm-replica routing, sorts tool schemas canonically, and appends turn deltas cleanly.
- **Manus:** Keeps tool definitions static across turns (controlling availability via decoding constraints/harness gates rather than removing tools) and strips live timestamps from the prefix.
- **Aider:** Places explicit Anthropic breakpoints (`--cache-prompts`) after its stable repo-map and read-only files, with optional keepalive pings (`--cache-keepalive-pings`) for >5-minute pauses.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Expecting hits below the minimum token floor (`<1,024` tokens) | Don't expect cache hits on tiny prompts; wait until the prefix crosses provider thresholds. |
| Enabling explicit `cache_control` writes on one-shot classifier calls | Only pay the 1.25x write premium when a prefix will be reused at least once within TTL. |
| Missing 5m TTL during 10–30m human diff reviews | Use Anthropic `"ttl": "1h"` (or OpenAI extended `prompt_cache_retention`); breaks even after 2 pauses. |
| Reconnecting MCP servers shuffling tool arrival order | Always sort combined built-in + MCP tools deterministically by fully-qualified name. |
| Reading only Anthropic's `usage.input_tokens` for total input | Sum `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` for true total input. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python `CacheStableHarnessSession`** enforcing canonical tool sorting, frozen prefixes, SHA-256 prefix-mutation detection, Anthropic 3-breakpoint & OpenAI `prompt_cache_key` builders, and exact cache hit/savings math.

```python
from __future__ import annotations

import copy
import hashlib
import json
from dataclasses import dataclass
from typing import Any


@dataclass
class CacheStats:
    total_input_tokens: int = 0
    cached_read_tokens: int = 0
    cache_write_tokens: int = 0
    uncached_input_tokens: int = 0
    unexpected_prefix_busts: int = 0

    @property
    def hit_ratio(self) -> float:
        return self.cached_read_tokens / self.total_input_tokens if self.total_input_tokens else 0.0

    def estimated_savings_usd(self, base_price_per_m: float = 3.00) -> float:
        uncached = (self.total_input_tokens / 1_000_000) * base_price_per_m
        actual = (
            (self.uncached_input_tokens / 1_000_000) * base_price_per_m
            + (self.cache_write_tokens / 1_000_000) * base_price_per_m * 1.25
            + (self.cached_read_tokens / 1_000_000) * base_price_per_m * 0.10
        )
        return max(0.0, uncached - actual)


class CacheStableHarnessSession:
    """Keeps tools + system frozen in canonical order and history strictly append-only."""

    def __init__(
        self, session_id: str, system_prompt: str, tools: list[dict[str, Any]], anthropic_ttl: str | None = None
    ) -> None:
        self.session_id = session_id
        self.anthropic_ttl = anthropic_ttl
        self._frozen_tools = [
            json.loads(json.dumps(t, sort_keys=True)) for t in sorted(tools, key=lambda t: t["name"])
        ]
        self._frozen_system = system_prompt
        self._messages: list[dict[str, Any]] = []
        self._static_hash = self._hash({"tools": self._frozen_tools, "system": self._frozen_system})
        self._last_len = 0
        self._last_hist_hash: str | None = None
        self.stats = CacheStats()

    @staticmethod
    def _hash(obj: Any) -> str:
        return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def append_message(self, role: str, content: str, reminder: str | None = None) -> None:
        """Append at the tail; dynamic reminders attach here, never to system."""
        if reminder:
            content = f"{content}\n\n<system-reminder>\n{reminder}\n</system-reminder>"
        self._messages.append({"role": role, "content": content})

    def _marker(self) -> dict[str, str]:
        return {"type": "ephemeral", **({"ttl": self.anthropic_ttl} if self.anthropic_ttl else {})}

    def build_anthropic_request(self, model: str, max_tokens: int = 8192) -> dict[str, Any]:
        """Build Anthropic Messages payload with 3 strategic breakpoints (tools, system, tail)."""
        tools = copy.deepcopy(self._frozen_tools)
        if tools:
            tools[-1]["cache_control"] = self._marker()
        system = [{"type": "text", "text": self._frozen_system, "cache_control": self._marker()}]
        messages = copy.deepcopy(self._messages)
        if messages and isinstance(messages[-1]["content"], str):
            messages[-1]["content"] = [
                {"type": "text", "text": messages[-1]["content"], "cache_control": self._marker()}
            ]
        self._verify_prefix_stability()
        return {"model": model, "max_tokens": max_tokens, "tools": tools, "system": system, "messages": messages}

    def build_openai_request(self, model: str) -> dict[str, Any]:
        """Build OpenAI Responses payload with deterministic prompt_cache_key routing."""
        self._verify_prefix_stability()
        return {
            "model": model,
            "prompt_cache_key": f"harness_{self.session_id}",
            "tools": copy.deepcopy(self._frozen_tools),
            "input": [{"role": "developer", "content": self._frozen_system}, *copy.deepcopy(self._messages)],
        }

    def _verify_prefix_stability(self) -> None:
        cur_static = self._hash({"tools": self._frozen_tools, "system": self._frozen_system})
        if cur_static != self._static_hash:
            self.stats.unexpected_prefix_busts += 1
            self._static_hash = cur_static
        if self._last_hist_hash is not None:
            if len(self._messages) < self._last_len or self._hash(self._messages[: self._last_len]) != self._last_hist_hash:
                self.stats.unexpected_prefix_busts += 1
        self._last_len = len(self._messages)
        self._last_hist_hash = self._hash(self._messages)

    def record_anthropic_usage(self, usage: dict[str, int]) -> None:
        uncached = usage.get("input_tokens", 0)
        write = usage.get("cache_creation_input_tokens", 0)
        read = usage.get("cache_read_input_tokens", 0)
        self.stats.uncached_input_tokens += uncached
        self.stats.cache_write_tokens += write
        self.stats.cached_read_tokens += read
        self.stats.total_input_tokens += uncached + write + read
```

---

## 8. Key Takeaways & Quick Self-Check

### Key Takeaways
- **Multi-turn agents have quadratic ($O(N^2)$) uncached costs:** Prompt caching turns that back into near-linear cost and cuts TTFT up to 80%.
- **Causal attention requires exact prefix matches:** Changing one token near the top invalidates KV states for every token after it.
- **Follow the Golden Rule of Prefix Stability:** Sorted frozen tools → frozen system prompt → repo rules → append-only history → volatile tail reminders.
- **Match provider mechanics:** Explicit breakpoints + 5m/1h TTL on Anthropic, `prompt_cache_key` sticky routing on OpenAI, stable prefixes for Gemini implicit caching.
- **Avoid per-turn sliding windows:** Batch-compact infrequently (Ch. 09–10) and monitor `cache_read / total_input` on every turn.

### Quick Self-Check

1. **You add a "Plan Mode" toggle that removes `write_file` and `run_shell` from `tools[]` mid-session on Turn 25. Why is the next turn 6x slower and 10x more expensive?**
   <details>
   <summary>Show Answer</summary>
   Tool definitions sit at the <strong>very start</strong> of the prompt prefix (evaluated before <code>system</code> and <code>messages</code>). Removing tools mutates position #0, invalidating cached KV states for the entire system prompt and all 25 turns of history. Keep <code>tools[]</code> unchanged, inject a tail <code>&lt;system-reminder&gt;</code> for Plan Mode, and enforce read-only rules in deterministic harness code.
   </details>

2. **Why does a simple "keep the last 20 messages" sliding window destroy prompt caching?**
   <details>
   <summary>Show Answer</summary>
   On Turns 21, 22, 23..., dropping the oldest message shifts the entire conversation prefix left by one message, causing a cache miss on every single turn (0% hit rate). Infrequent batch compaction (e.g., 85% down to 35%) preserves 90%+ cache hits across all turns in between.
   </details>

3. **On Anthropic's API, your users typically pause 10–15 minutes between turns to review diffs. Should you use the 5-minute TTL (1.25x write) or 1-hour TTL (2.0x write)?**
   <details>
   <summary>Show Answer</summary>
   Use the <strong>1-hour TTL</strong>. With 10–15 minute gaps, a 5-minute cache expires before every reply (paying 1.25x cold write every single turn, 0% hits). A 1-hour TTL pays 2.0x once on Turn 1, hits at 0.1x on every reply, and refreshes the 1-hour timer for free, breaking even by Turn 3.
   </details>

4. **Why does OpenAI provide `prompt_cache_key` even though OpenAI's prompt caching is automatic?**
   <details>
   <summary>Show Answer</summary>
   KV-cache tensors live in memory on specific GPU serving replicas. Without a routing hint, sequential turns can be load-balanced to different machines and miss warm caches. Passing a consistent <code>prompt_cache_key</code> (e.g., session ID) routes turns of the same conversation to the same serving pool.
   </details>

---

[← 07. System Prompt Assembly & Instruction Hierarchy](./07-system-prompt-assembly-and-instruction-hierarchy.md) | [Table of Contents](../README.md) | [09. Context Window Budgeting →](./09-context-window-budgeting.md)
