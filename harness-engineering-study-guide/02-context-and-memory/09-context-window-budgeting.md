> **Module 2: Context & Memory** | Prerequisites: Chapters 07–08 | Reading Time: ~12 min
>
> [← 08. Prompt Caching & Prefix Stability](./08-prompt-caching-and-prefix-stability.md) | [Table of Contents](../README.md) | [10. Context Compaction & Summarization →](./10-context-compaction-and-summarization.md)

# 09. Context Window Budgeting

A 200k- or 1M-token context window sounds like an infinite whiteboard, but treating it like a landfill causes two disasters: **silent intelligence decay** long before the window fills, and **hard runtime crashes** (`400 context_length_exceeded` or mid-JSON `max_tokens` cutoffs). This chapter shows how to measure, partition, and police your context window like systems engineers manage RAM.

---

## 1. The Simple Idea: A Hardware Engineer's Workbench

Picture debugging a circuit board on a **10-foot workbench**:
1. **Reserve open workspace to build:** Covering all 10 feet with manuals leaves zero room to lay down the board and solder (**output & thinking headroom**).
2. **Clutter degrades accuracy:** Even at 70% full, piles of old schematics slow you down and make you grab the wrong pin (**context rot**).

**What breaks without budgeting?**
- **Hard API crashes:** One large `git diff` or `pytest` log triggers `400 context_length_exceeded`.
- **Truncated tool calls:** Filling 199.5k of a 200k window leaves 500 tokens to think and write a patch, hitting `max_tokens` mid-JSON.
- **Silent quality collapse:** Noisy logs make the agent hallucinate paths and forget original constraints.

---

## 2. Why This Matters in a Real Agent Harness

Every token left sitting in context pays a **triple tax**:
- **Accuracy tax (Context Rot):** Stale files and dead-end logs dilute attention away from active code.
- **Latency tax:** Larger KV caches require more GPU memory bandwidth per generated token, slowing streaming.
- **Cost tax:** Even at 90% cache discount, dragging 150k stale tokens across 40 turns adds up (and costs full price on any cache miss).

---

## 3. The Big Picture

Partition a **200,000-token** window into explicit zones with reserved output headroom:

<!-- visual:context-budget-bar -->
```mermaid
flowchart LR
    subgraph Budget["200,000-Token Context Window (Total Hard Ceiling)"]
        direction LR
        Sys["System\n~4k (0–4k)"] --> Tools["Tools\n~12k (4k–16k)"] --> Pin["Pinned\n~10k (16k–26k)"] --> Hist["Conversation History\n0..134k (Compaction Trigger @ 128k)"]
    end
    Head["Output Headroom\n~40k Reserved (160k–200k)\nThinking + Output"]
    Budget ---|"160k Usable Input Cap"| Head
```

Before every LLM call, run a **Pre-Turn Budget Gate** with graduated thresholds:

```mermaid
flowchart TD
    S["Before LLM Call: Estimate Total Input Tokens"] --> R["Usable Input = Window - Output/Thinking Reserve - Safety Margin"]
    R --> P["Utilization = Estimated Input / Usable Input Budget"]

    P -->|"Below 65% (Green)"| G["Send Request Normally (Preserve Prompt Cache!)"]
    P -->|"65% - 75% (Yellow)"| Y["Soft Warning: Stop Auto-Pinning Optional Context"]
    P -->|"75% - 85% (Orange)"| O["Proactive Pruning: Micro-Compact Old Tool Outputs (Ch. 10/11)"]
    P -->|"85% or Higher (Red)"| C["Hard Compaction: Summarize History Down to ~35%"]

    O --> G
    C --> G
```

---

## 4. Deep Dive

### 4.1 Tokens vs. Characters vs. Cross-Provider Tokenizers

Modern LLMs use subword tokenizers like **Byte-Pair Encoding (BPE)** (100k–256k vocabularies). The textbook `"4 chars = 1 token"` rule only fits English prose and breaks badly on coding-agent inputs:

| Content Type | Example | Chars / Token | Why It Matters |
| :--- | :--- | :---: | :--- |
| **English Prose** | `"Fix the login timeout bug."` | ~4.0 | The classic rule-of-thumb case. |
| **Source Code** | `def verify_jwt(token: str) -> dict:` | ~3.0–3.5 | Operators and indentation add extra tokens. |
| **JSON / Stack Traces / Logs** | `{"id":"9f8a2b","ok":true}` | ~2.2–2.8 | Quotes, braces, and hex IDs explode counts. |
| **CJK / Non-Latin Text** | `"エージェントのコンテキスト管理"` | ~1.0–2.0 | Multi-byte UTF-8 uses 2x–3x more tokens per char. |
| **Base64 / Minified JS** | `eyJhbGciOiJIUzI1NiIs...` | ~1.2–1.8 | One tiny minified bundle can eat 40k tokens! |

**Cross-provider mismatch:** OpenAI (`tiktoken`: `cl100k_base`/`o200k_base`), Anthropic (proprietary BPE via `/v1/messages/count_tokens`), and Gemini (SentencePiece via `countTokens`) differ by **15%–25%**, and local text counts miss hidden message-framing, tool-schema, and image/PDF tokens.

---

### 4.2 Context Rot & "Lost in the Middle"

A model's **advertised window** (hard API limit, e.g., 200k or 1M) is far larger than its **effective window** (where peak reasoning holds):
1. **"Lost in the Middle" (Liu et al., Stanford 2023):** Attention follows a U-shaped curve: high recall at the **start** (primacy) and **end** (recency), with sharp recall drops in the **middle**.
2. **Context Rot (Chroma Research, July 2025):** Across 18 frontier models, reasoning accuracy degrades steadily as input length grows, well before nominal limits. **Semantically similar distractors** (outdated file versions, three earlier failed bug fixes) hurt accuracy far more than raw length alone.

---

### 4.3 Partitioning the Context Budget (Including Thinking Headroom)

Divide a **200,000-token** budget into explicit monitored buckets instead of one flat pool:

| Bucket | Target | Hard Cap / Rule | What Lives Here |
| :--- | :---: | :---: | :--- |
| **1. Output & Thinking Headroom** | **32k–40k** | Reserved first | Reasoning/thinking tokens + visible reply + large patch tool calls. Never touched by input. |
| **2. Safety Margin** | **8k–10k** | Reserved first | Cushion for tokenizer drift, hidden framing, and sudden large outputs. |
| **3. System Prompt + Env** | **2k–5k** | 8k | Identity, hard policies, OS/shell metadata (Ch. 07). |
| **4. Tool & MCP Schemas** | **4k–15k** | 25k | Built-in + MCP schemas; switch to deferred tool search above cap (Ch. 12, 19). |
| **5. Repo Rules & Pinned Context** | **2k–10k** | 16k | `AGENTS.md`/`CLAUDE.md`, active plan, `@`-pinned files. |
| **6. Rolling Conversation History** | **Remainder (~100k–130k)** | **Compact at ~80–85%** | Turns and tool results; micro-compact then summarize (Ch. 10). |

**Don't forget thinking/reasoning tokens:** Reasoning models draw internal thinking tokens from the `max_tokens` output ceiling. Reserving only 4k tokens lets a model spend 4k thinking and hit `max_tokens` mid-patch; reserve **16k–32k+ tokens** and subtract it *before* computing usable input budget.

---

### 4.4 Hybrid Token Counting & Provider `usage` Formulas

Combine three counting methods instead of relying on slow HTTP calls every turn or drifting char estimates:
1. **Anchor on Ground Truth (0 ms, free, 100% exact):** Read exact `usage` from the previous turn's API response + assistant output tokens.
2. **Estimate Only the New Delta Locally (<1 ms, free):** Estimate only bytes appended since the last turn with conservative ratios (`chars / 3.0` for code, `chars / 2.4` for JSON, `1.2` tokens per non-ASCII char).
3. **Verify Selectively at Boundaries (100–400 ms, free/rate-limited):** Call provider `count_tokens` (`POST /v1/messages/count_tokens`, Gemini `countTokens`, OpenAI `/v1/responses/input_tokens`) only when crossing high watermarks (>75%) or attaching images/PDFs.

**Critical provider `usage` bug:** On Anthropic, `usage["input_tokens"]` counts *only* uncached tokens! You **must** sum `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`. On OpenAI (`input_tokens`/`prompt_tokens`) and Gemini (`promptTokenCount`), cached tokens are already included in the total.

---

### 4.5 Graduated Watermarks & Hysteresis

React smoothly across four pressure tiers with strong **hysteresis** (trigger high, compress low) so you never thrash the prompt cache (Ch. 08):

| Zone | Utilization | Harness Action | Cache Impact |
| :--- | :---: | :--- | :--- |
| **Green** | **0%–64%** | Append-only normal operation (with Ch. 11 output caps). | 100% preserved |
| **Yellow** | **65%–74%** | Show meter; stop auto-pinning optional extras; tighten per-tool caps. | 100% preserved |
| **Orange** | **75%–84%** | Batch-run lightweight micro-compaction on stale tool outputs (not one per turn). | Single batch reset |
| **Red** | **>= 85%** | Run full LLM compaction (Ch. 10), dropping back down to **~25%–35%**. | One reset → 15–30 fresh high-hit turns |

---

## 5. How Real Harnesses Do It

- **Claude Code:** Sums Anthropic's three input token fields continuously, reserves output/thinking headroom, exposes `/context` bucket breakdowns (system, tools, MCP, `CLAUDE.md`, messages), and auto-compacts before hitting hard limits.
- **OpenAI Codex CLI:** Sets per-model context ceilings and auto-compaction thresholds from Responses API `usage`, capping schemas and `AGENTS.md` bytes cleanly.
- **Aider:** Partitions context visibly via `/tokens` across system prompt, bounded `--map-tokens` repo-map (1k–4k), editable files, and `max_chat_history_tokens` with background summarization.
- **Gemini CLI:** Applies budget warnings and history compression even on 1M-token models because cost, latency, and context rot still punish bloated logs.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Reading only Anthropic's `usage.input_tokens` (misses cached tokens) | Normalize usage through one helper summing `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`. |
| Measuring utilization against raw window instead of usable input | Always compute `usable_input = ceiling - reserved_output - reserved_thinking - safety_margin` first. |
| Letting 8 MCP servers consume 65k tokens of tool schemas | Budget schemas explicitly, warn above ~15–20% of usable input, and use deferred loading (Ch. 12 & 19). |
| Using `len(text) / 4` on minified JSON/code without margin | Use conservative divisors (`chars / 2.4` JSON, `chars / 3.0` code), cap tool outputs (Ch. 11), and keep a safety margin. |
| Setting compaction at 900k on a 1M model (ignoring context rot) | Enforce a lower **effective working ceiling** (e.g., 150k–250k) for routine coding loops. |

---

## 7. Build It Yourself: Mini-Lab

Below is a dependency-free **Python `ContextBudgetManager`** implementing normalized multi-provider usage accounting, output/thinking reserve partitioning, conservative local delta estimation, and four-tier watermark decisions.

```python
from __future__ import annotations

import math
from dataclasses import dataclass
from enum import Enum
from typing import Any


class BudgetAction(str, Enum):
    NORMAL = "normal"                   # < 65%: append-only, max cache hits
    SOFT_WARN = "soft_warn"             # 65-75%: pause optional context
    PROACTIVE_PRUNE = "proactive_prune" # 75-85%: batch-clear stale tool outputs
    HARD_COMPACT = "hard_compact"       # >= 85%: full LLM compaction down to ~35%


@dataclass(frozen=True)
class ModelBudgetConfig:
    model_name: str
    provider: str                         # "anthropic" | "openai" | "gemini"
    nominal_context_window: int
    effective_context_ceiling: int        # Lower cap to curb context rot
    reserved_output_tokens: int = 16_384
    reserved_thinking_tokens: int = 16_384
    safety_margin_tokens: int = 8_000
    soft_warn_ratio: float = 0.65
    prune_ratio: float = 0.75
    compact_ratio: float = 0.85

    @property
    def usable_input_budget(self) -> int:
        ceiling = min(self.nominal_context_window, self.effective_context_ceiling)
        reserved = self.reserved_output_tokens + self.reserved_thinking_tokens + self.safety_margin_tokens
        return max(1, ceiling - reserved)


@dataclass(frozen=True)
class BudgetReport:
    estimated_input_tokens: int
    usable_input_budget: int
    utilization_ratio: float
    remaining_input_tokens: int
    action: BudgetAction
    reason: str


def extract_authoritative_input_tokens(provider: str, usage: dict[str, Any]) -> int:
    """Normalize exact total input tokens (safely sums Anthropic's split cache fields)."""
    if provider == "anthropic":
        return (
            int(usage.get("input_tokens", 0))
            + int(usage.get("cache_creation_input_tokens", 0))
            + int(usage.get("cache_read_input_tokens", 0))
        )
    if provider == "openai":
        return int(usage.get("input_tokens") or usage.get("prompt_tokens", 0))
    if provider == "gemini":
        return int(usage.get("promptTokenCount", 0))
    raise ValueError(f"Unsupported provider: {provider}")


def estimate_delta_tokens_conservative(text: str, content_kind: str = "code") -> int:
    """Fast, offline conservative estimator for newly appended deltas."""
    if not text:
        return 0
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    non_ascii = len(text) - ascii_chars
    cpt = {"prose": 3.8, "code": 3.0, "json": 2.4}.get(content_kind, 3.0)
    return math.ceil(ascii_chars / cpt + non_ascii * 1.2) + 12  # +12 framing tokens


class ContextBudgetManager:
    """Hybrid tracker: exact API usage anchor + conservative local pending deltas."""

    def __init__(self, config: ModelBudgetConfig, initial_static_tokens: int = 0) -> None:
        self.config = config
        self._anchored = initial_static_tokens
        self._pending = 0

    def record_turn_usage(self, api_usage: dict[str, Any], assistant_output_tokens: int = 0) -> None:
        self._anchored = extract_authoritative_input_tokens(self.config.provider, api_usage) + assistant_output_tokens
        self._pending = 0

    def record_pending_delta(self, text: str, content_kind: str = "code") -> int:
        delta = estimate_delta_tokens_conservative(text, content_kind)
        self._pending += delta
        return delta

    def reset_after_compaction(self, new_estimated_tokens: int) -> None:
        self._anchored, self._pending = new_estimated_tokens, 0

    def evaluate(self) -> BudgetReport:
        est = self._anchored + self._pending
        usable = self.config.usable_input_budget
        ratio = est / usable
        if ratio >= self.config.compact_ratio:
            action, reason = BudgetAction.HARD_COMPACT, f"Reached {ratio:.1%}: trigger full compaction to ~35%."
        elif ratio >= self.config.prune_ratio:
            action, reason = BudgetAction.PROACTIVE_PRUNE, f"At {ratio:.1%}: batch-clear stale tool outputs."
        elif ratio >= self.config.soft_warn_ratio:
            action, reason = BudgetAction.SOFT_WARN, f"At {ratio:.1%}: pause optional pinning & tighten caps."
        else:
            action, reason = BudgetAction.NORMAL, f"Healthy ({est:,}/{usable:,} tok, {ratio:.1%})."
        return BudgetReport(est, usable, ratio, usable - est, action, reason)
```

---

## 8. Key Takeaways & Quick Self-Check

### Key Takeaways
- **Never trust `chars / 4` blindly:** Code, JSON, stack traces, minified files, and non-Latin text tokenize far denser, and tokenizers vary 15%–25% across providers.
- **Advertised window != effective window:** *Lost in the Middle* and *Context Rot* degrade reasoning long before 100% capacity.
- **Reserve output & thinking headroom first:** Subtract `reserved_output + reserved_thinking + safety_margin` before measuring input utilization.
- **Use hybrid token tracking:** Anchor to exact provider `usage` (summing Anthropic's split cache fields!), estimate only new deltas locally, and call `count_tokens` selectively at boundaries.
- **Use graduated thresholds with hysteresis:** Stay append-only in Green/Yellow, then batch-prune or compact back down to ~35% to protect prompt caching.

### Quick Self-Check

1. **On a 200k Claude model, Turn 22 returns `usage = {"input_tokens": 150, "cache_creation_input_tokens": 4200, "cache_read_input_tokens": 148000, "output_tokens": 2100}`. How many input tokens does Turn 23 start with?**
   <details>
   <summary>Show Answer</summary>
   Turn 22's total input was <code>150 + 4,200 + 148,000 = 152,350</code> tokens. Adding Turn 22's assistant reply (<code>2,100</code> tokens) means Turn 23 starts at <strong>154,450 tokens</strong>, already well into the high-pressure zone once output/thinking headroom is reserved.
   </details>

2. **Why does a 1,000,000-token model still benefit from budgeting and compacting around 150k–250k tokens during coding loops?**
   <details>
   <summary>Show Answer</summary>
   Three reasons: (1) <strong>Context Rot &amp; Lost in the Middle</strong> reduce reasoning accuracy as stale logs pile up; (2) <strong>Latency</strong> increases as KV caches grow; and (3) <strong>Cost</strong> still compounds across dozens of turns even with a 90% cache discount.
   </details>

3. **You enable reasoning/thinking (reserving 16,384 thinking + 16,384 output tokens) on a 200,000-token model and set your compaction trigger to 190,000 input tokens. What goes wrong?**
   <details>
   <summary>Show Answer</summary>
   <code>190,000 + 32,768 = 222,768</code> exceeds the 200,000 hard limit! The API rejects the request with HTTP <code>400</code>, or if you clamp <code>max_tokens</code> down to 10,000, the model can burn all 10,000 tokens thinking and cut off its code edit mid-JSON. Subtract output + thinking + safety reserves <em>first</em> (~159k usable input) and compact at ~85% of that (~135k).
   </details>

4. **Why is "anchoring on last turn's API `usage` + local delta estimation" better than calling `count_tokens` on every single turn?**
   <details>
   <summary>Show Answer</summary>
   Calling <code>count_tokens</code> every turn adds 100–400 ms network latency and consumes API rate limits per step. Anchoring on the last response's exact <code>usage</code> is 100% accurate and free (0 ms), leaving only the small new delta to estimate locally, reserving <code>count_tokens</code> for high thresholds or multimodal files.
   </details>

---

[← 08. Prompt Caching & Prefix Stability](./08-prompt-caching-and-prefix-stability.md) | [Table of Contents](../README.md) | [10. Context Compaction & Summarization →](./10-context-compaction-and-summarization.md)
