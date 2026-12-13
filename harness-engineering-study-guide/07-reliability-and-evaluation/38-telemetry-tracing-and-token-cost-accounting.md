> **Module 7: Reliability & Evaluation** | Prerequisites: Chapters 08, 09 & 37 | Reading Time: ~14 min
>
> [← 37. Transcript Logging & Deterministic Replay](./37-transcript-logging-and-deterministic-replay.md) | [Table of Contents](../README.md) | [39. Model Routing & Rate-Limit Fallbacks →](./39-model-routing-and-rate-limit-fallbacks.md)

# 38. Telemetry, Tracing & Token/Cost Accounting

Individual `.jsonl` transcripts (Ch. 37) debug one session; across 200 engineers or 5,000 CI runs a day, you need fleet-wide visibility into latency regressions, cache-hit drops, multi-agent flamegraphs, exact multi-bucket USD accounting, and **hard budget kill switches** that stop runaway overnight loops.

---

## 1. The Simple Idea

Scaled to a 50-restaurant chain:
- A **transcript** (Ch. 37) is security-camera footage of one dinner order.
- **Distributed Tracing** is a color-coded stopwatch showing Order #482 spent 11 of 18 minutes waiting on the grill, not the waiter.
- **Cost Accounting & Budgets** is the cash register + automatic gas shutoff valve knowing saffron costs 50× more than salt and stopping a faulty stove before it burns \$500 on one soup.

Without telemetry, harnesses suffer **invisible cache regressions** (90% → 0% multiplying bills 5×–10× silently), **wildly wrong cost math** ignoring reasoning/cache buckets, and **3 a.m. runaway loops**.

---

## 2. Why This Matters in a Real Agent Harness

Observability turns harness engineering from guesswork into measurement: pinpointing whether slowness comes from LLMs vs. unindexed `grep`/cold LSP/Docker boot, verifying whether compaction (Ch. 10) or deferred loading (Ch. 12) actually lowered **tokens per resolved task**, stitching parallel subagent (Ch. 26) and MCP (Ch. 19) trees into one flamegraph, and enabling enterprise chargeback + spend caps.

---

## 3. The Big Picture

In **OpenTelemetry (OTel)**, one end-to-end user task is a **Trace** (`trace_id`) composed of nested timed **Spans** (`span_id`, `parent_span_id`):

<!-- visual:otel-trace-waterfall -->
```mermaid
flowchart TD
    Root["Trace trace_id=7f3a9c (14.8s | $0.042 | Cache Hit: 86%)\ninvoke_agent: coding-harness"]
    T1["turn: 1 (5.1s)"]
    T1A["chat claude-sonnet-4-6 (2.4s · TTFT 0.45s · 8.2k in / 7.1k cached / 120 out)"]
    T1B["execute_tool: ripgrep (0.3s · ok)"]
    T1C["execute_tool: read_file (0.1s · ok)"]

    T2["turn: 2 (6.8s)"]
    T2A["chat claude-sonnet-4-6 (2.9s · TTFT 0.50s)"]
    T2B["invoke_agent: test-runner subagent (3.8s)"]
    T2B1["chat claude-haiku-4-5 (0.9s)"]
    T2B2["execute_tool: bash (2.7s · pytest: 12 passed)"]

    T3["turn: 3 (2.9s)"]
    T3A["chat claude-sonnet-4-6 (2.7s · stop_reason: end_turn)"]
    T3B["budget_check (under 1ms · spent $0.042 / $2.00 cap)"]

    Root --> T1 & T2 & T3
    T1 --> T1A & T1B & T1C
    T2 --> T2A & T2B
    T2B --> T2B1 & T2B2
    T3 --> T3A & T3B
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Distributed Tracing: Traces, Spans & Context Propagation

Four vocabulary terms cover everything: **Trace** (one full task linked by `trace_id`), **Span** (one timed unit with key-value attributes), **Context Propagation** (`traceparent` passed into subagents and remote MCP headers so child spans nest cleanly), and **Metric** (aggregated counters/histograms like P95 TTFT or USD/hour).

Organize spans in **five levels**: (1) `invoke_agent` root span (`session.id`, outcome), (2) `agent.turn` ReAct iteration, (3) `chat <model>` inference (tokens, finish reason, TTFT), (4) `execute_tool <name>` (tool name, call ID, exit status; **always split `human.approval_wait` into its own span** so 45s of human review never pollutes tool latency!), and (5) child `invoke_agent <subagent>`.

### 4.2 OpenTelemetry GenAI Semantic Conventions

The vendor-neutral **OTel GenAI Semantic Conventions** (`open-telemetry/semantic-conventions-genai`, pin a schema version while `gen_ai.*` matures under Development) work across Jaeger, Tempo, Datadog, SigNoz, Sentry, Honeycomb, Langfuse, and Phoenix:

| Span Type | Span Name | Standard Attributes |
| :--- | :--- | :--- |
| **Agent Run** | `invoke_agent {gen_ai.agent.name}` | `gen_ai.operation.name = "invoke_agent"`, `gen_ai.agent.name`, `gen_ai.agent.id`, `gen_ai.conversation.id` |
| **LLM Call** | `{gen_ai.operation.name} {gen_ai.request.model}` | `gen_ai.operation.name = "chat"`/`"generate_content"`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.response.finish_reasons` |
| **Token Usage** | *(on LLM span)* | Core: `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` · Extended: `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens`, `gen_ai.usage.reasoning.output_tokens` |
| **Tool Call** | `execute_tool {gen_ai.tool.name}` | `gen_ai.operation.name = "execute_tool"`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type` (`"function"`/`"extension"`) |

Emit standard histograms: `gen_ai.client.token.usage`, `gen_ai.client.operation.duration`, and `gen_ai.server.time_to_first_token` / `gen_ai.client.operation.time_to_first_chunk`. **Privacy rule:** Omit raw prompts/code (`gen_ai.input.messages`) by default unless opted-in and redacted (Ch. 37).

### 4.3 Six High-Signal Harness Metrics

1. **P50/P95 TTFT & TPOT:** High TTFT flags cold caches or bloated contexts (Ch. 08, 09).
2. **Latency Breakdown:** Split wall-clock time into `llm_ms`, `tool_ms`, `human_approval_ms`, and `harness_overhead_ms`.
3. **Prompt Cache Hit Ratio:** $\text{Cache Hit Ratio} = \text{cache\_read\_input\_tokens} / \text{total\_input\_tokens}$ (healthy multi-turn sessions sit at **75%–95%**; <50% signals prefix breakage).
4. **Tool Failure Rate (by Tool & Class):** Separate `edit_file` mismatch bugs (Ch. 14) from expected TDD `bash` test failures and `mcp_*` infra errors.
5. **Tokens & Cost per Resolved Task:** A cheap model burning 18 turns / 400k tokens can cost *more* than a frontier model finishing in 4 turns / 60k tokens.
6. **Loop / Intervention Rate:** Share of runs hitting doom loops (Ch. 05), turn caps, or user `Ctrl+C` aborts.

### 4.4 Accurate Cost Accounting (Five Token Buckets)

Naive `input * in_price + output * out_price` misses by **300%–800%**. Modern APIs bill across **five buckets** (plus optional `> 200k` long-context 2× surcharges):

| Bucket | Typical Multiplier (vs. Base Input) | Billing Nuance |
| :--- | :--- | :--- |
| **Uncached Input** | `1.0x` | Freshly processed prompt tokens. |
| **Cache Write** | `1.25x` (5m) / `2.0x` (1h) Anthropic; `1.0x` OpenAI/Gemini | Small upfront premium paying off on turn 2. |
| **Cache Read** | `0.1x`–`0.25x` | 75%–90% multi-turn discount. |
| **Visible Output** | `3x`–`5x` | Text and tool-call JSON arguments. |
| **Reasoning / Thinking** | Same as **Output (`3x`–`5x`)** | Billed at output rates even when hidden/summarized! |

**#1 Provider Bug (Inclusive vs. Exclusive Counts):**
- **OpenAI & Gemini (Inclusive):** `input_tokens` *includes* `cached_tokens`, so $\text{uncached\_in} = \text{input\_tokens} - \text{cache\_read\_tokens}$ (and `output_tokens` includes `reasoning_tokens`; check Gemini `thoughtsTokenCount` in your adapter).
- **Anthropic Messages API (Exclusive Input):** `usage.input_tokens` is *uncached only*, so $\text{total\_in} = \text{input\_tokens} + \text{cache\_creation\_input\_tokens} + \text{cache\_read\_input\_tokens}$ (avoiding bogus `4500%` cache hit ratios!).

**Worked Example:** At \$3/1M input, \$3.75/1M cache write, \$0.30/1M cache read, \$15/1M output, one turn with 1,200 uncached, 4,000 cache write, 40,000 cache read, 300 visible + 1,700 reasoning output costs:

$$\text{Cost} = \frac{1{,}200 \times 3 + 4{,}000 \times 3.75 + 40{,}000 \times 0.30 + (300 + 1{,}700) \times 15}{1{,}000{,}000} = \$0.0606$$

versus \$0.1656 naive uncached math (~3× higher). Always normalize into a mutually exclusive `NormalizedUsage` inside your adapter (Ch. 39).

### 4.5 Budgets, Quotas & Runaway-Spend Kill Switches

1. **Hierarchical Scopes:** Per-call output/thinking cap, per-session USD + turn cap, **shared parent + subagent pool** (never give 10 subagents fresh \$5 caps turning \$5 into \$55!), and gateway org/user rolling quotas.
2. **Pre-Flight Reservation:** Estimate worst-case incremental cost before calling the LLM; block before sending if `spent + estimated > hard_cap`.
3. **80% Soft Warning → 100% Hard Kill Switch:** Inject a wrap-up nudge at 80% so the agent finishes cleanly; at 100%, cancel in-flight subagents (`asyncio.Task.cancel()`), transition to `budget_exceeded` (Ch. 06), persist work, and let the user raise `--max-budget-usd` if desired.
4. **Spend-Velocity Breaker:** Pause and alert if burn rate spikes abnormally (e.g., \$2.00 in 20 seconds).

---

## 5. How Real Harnesses Do It

- **Claude Code:** Native OTel (`CLAUDE_CODE_ENABLE_TELEMETRY=1`), interactive `/cost`, and CI `--max-budget-usd` / `--max-turns`.
- **Gemini CLI:** Native OTel traces/metrics to local collectors or Google Cloud Monitoring covering latency, cached/thinking tokens, and tool rates.
- **OpenAI Agents SDK & Codex CLI:** Propagates trace contexts across handoffs/subagents with structured `cached_tokens` / `reasoning_tokens` usage and OTel/Langfuse/Arize exporters.
- **LiteLLM Proxy & Enterprise Gateways:** Centralized per-key/team spend caps and versioned pricing tables rejecting overspend with HTTP 400/429.

### Observability Backend Ecosystem

| Tool / Platform | Primary Strength | Typical Fit |
| :--- | :--- | :--- |
| **OpenTelemetry Collector (OTLP)** | Vendor-neutral instrumentation & routing layer fanning out to any backend. | Universal foundation for every production harness. |
| **Langfuse** | Open-source, self-hostable LLM observability with nested traces, cost dashboards, prompt versioning, and eval scoring. | Teams wanting open-source control + LLM trace inspection. |
| **LangSmith** | Deep multi-turn trajectory viewer, cost/latency attribution, and trace-to-dataset feedback loops. | Teams iterating on complex multi-step agent graphs. |
| **Datadog LLM Observability** | Correlates LLM spans with microservices, K8s pods, DB queries, and APM alerts. | Enterprises standardized on Datadog APM. |
| **OpenObserve / Grafana Tempo** | Cost-efficient open-source storage for high-volume raw OTLP traces, logs, and Prometheus metrics. | Infrastructure teams storing millions of raw spans cheaply. |

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Double-counting inclusive tokens** | Applying Anthropic's exclusive sum to OpenAI's inclusive `prompt_tokens` bills cached tokens twice. | Normalize every provider into mutually exclusive `NormalizedUsage` with adapter unit tests. |
| **Hardcoded model pricing** | Vendor price cuts or `>200k` surcharges cause months of phantom cost reports. | Load versioned pricing JSON independently and always log raw token buckets alongside USD. |
| **Unbounded subagent budgets** | 8 subagents each spend \$0.80, blowing a \$1.00 parent cap by 7×. | Share one thread-safe `SharedBudgetLedger` down the entire agent tree. |
| **Sync OTel HTTP blocking loop** | Slow/down collector stalls every CLI tool call for 3 seconds. | Use async `BatchSpanProcessor` with short timeouts and drop-on-full buffers. |
| **High-cardinality metric labels** | Putting `session_id` or `file_path` on Prometheus metrics crashes metric storage. | Keep high-cardinality IDs on **Spans/Logs**; keep Metric labels low-cardinality (`model`, `provider`, `tool_name`, `status`). |

---

## 7. Build It Yourself: Mini-Lab

This Python cost & budget engine normalizes Anthropic (exclusive) and OpenAI (inclusive) usage, calculates multi-bucket USD cost (including `> 200k` multipliers), maps standard OTel `gen_ai.*` span attributes, and enforces an atomic shared parent/subagent budget with an 80% nudge and 100% kill switch.

```python
from __future__ import annotations

import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Iterator


@dataclass(frozen=True)
class ModelPricing:
    input_per_m: float
    cache_write_per_m: float
    cache_read_per_m: float
    output_per_m: float  # Visible + reasoning tokens
    long_context_threshold: int = 200_000
    long_context_multiplier: float = 1.0


@dataclass(frozen=True)
class NormalizedUsage:
    """Mutually exclusive token buckets safe to sum without double-counting."""
    uncached_input: int
    cache_write_input: int
    cache_read_input: int
    visible_output: int
    reasoning_output: int

    @property
    def total_input(self) -> int:
        return self.uncached_input + self.cache_write_input + self.cache_read_input

    @property
    def total_output(self) -> int:
        return self.visible_output + self.reasoning_output

    @property
    def cache_hit_ratio(self) -> float:
        return (self.cache_read_input / self.total_input) if self.total_input else 0.0

    def to_otel_attributes(self) -> dict[str, int]:
        attrs = {"gen_ai.usage.input_tokens": self.total_input, "gen_ai.usage.output_tokens": self.total_output}
        if self.cache_read_input > 0:
            attrs["gen_ai.usage.cache_read.input_tokens"] = self.cache_read_input
        if self.cache_write_input > 0:
            attrs["gen_ai.usage.cache_creation.input_tokens"] = self.cache_write_input
        if self.reasoning_output > 0:
            attrs["gen_ai.usage.reasoning.output_tokens"] = self.reasoning_output
        return attrs


def normalize_anthropic_usage(raw: dict[str, Any]) -> NormalizedUsage:
    """Anthropic input_tokens is EXCLUSIVE of cache read/write; output folds in thinking."""
    return NormalizedUsage(
        uncached_input=int(raw.get("input_tokens", 0)),
        cache_write_input=int(raw.get("cache_creation_input_tokens", 0)),
        cache_read_input=int(raw.get("cache_read_input_tokens", 0)),
        visible_output=int(raw.get("output_tokens", 0)),
        reasoning_output=0,
    )


def normalize_openai_usage(raw: dict[str, Any]) -> NormalizedUsage:
    """OpenAI input_tokens is INCLUSIVE of cached tokens; output includes reasoning."""
    total_in = int(raw.get("input_tokens", raw.get("prompt_tokens", 0)))
    cache_read = int(raw.get("input_tokens_details", {}).get("cached_tokens", 0))
    total_out = int(raw.get("output_tokens", raw.get("completion_tokens", 0)))
    reasoning = int(raw.get("output_tokens_details", {}).get("reasoning_tokens", 0))
    return NormalizedUsage(max(0, total_in - cache_read), 0, cache_read, max(0, total_out - reasoning), reasoning)


def calculate_cost_usd(usage: NormalizedUsage, pricing: ModelPricing) -> float:
    mult = pricing.long_context_multiplier if usage.total_input > pricing.long_context_threshold else 1.0
    cost = (
        usage.uncached_input * pricing.input_per_m * mult
        + usage.cache_write_input * pricing.cache_write_per_m * mult
        + usage.cache_read_input * pricing.cache_read_per_m * mult
        + usage.total_output * pricing.output_per_m
    ) / 1_000_000.0
    return round(cost, 8)


class BudgetExceededError(RuntimeError):
    """Raised when shared parent + subagent spend hits the hard cap."""


class SharedBudgetLedger:
    def __init__(self, max_cost_usd: float, soft_warn_ratio: float = 0.80) -> None:
        self.max_cost_usd, self.soft_warn_ratio = max_cost_usd, soft_warn_ratio
        self._lock = threading.Lock()
        self.spent_usd, self.soft_warning_emitted, self.call_count = 0.0, False, 0

    def check_preflight(self, estimated_min_usd: float = 0.0) -> None:
        with self._lock:
            if self.spent_usd + estimated_min_usd >= self.max_cost_usd:
                raise BudgetExceededError(f"Hard budget cap reached: ${self.spent_usd:.4f} / ${self.max_cost_usd:.4f}")

    def record_spend(self, cost_usd: float) -> str | None:
        with self._lock:
            self.spent_usd += cost_usd
            self.call_count += 1
            if self.spent_usd >= self.max_cost_usd:
                raise BudgetExceededError(f"Hard budget cap reached: ${self.spent_usd:.4f} / ${self.max_cost_usd:.4f}")
            if not self.soft_warning_emitted and self.spent_usd >= self.max_cost_usd * self.soft_warn_ratio:
                self.soft_warning_emitted = True
                pct = int((self.spent_usd / self.max_cost_usd) * 100)
                return f"[Budget Notice: {pct}% of budget (${self.spent_usd:.3f}/${self.max_cost_usd:.2f}) spent. Wrap up verification.]"
            return None


@contextmanager
def trace_llm_span(provider: str, model: str, ledger: SharedBudgetLedger, pricing: ModelPricing) -> Iterator[dict[str, Any]]:
    ledger.check_preflight()
    start = time.perf_counter()
    span: dict[str, Any] = {
        "name": f"chat {model}",
        "attributes": {"gen_ai.operation.name": "chat", "gen_ai.provider.name": provider, "gen_ai.request.model": model},
        "usage": None, "ttft_s": None, "budget_nudge": None,
    }
    try:
        yield span
    finally:
        span["duration_s"] = round(time.perf_counter() - start, 4)
        if isinstance(span.get("usage"), NormalizedUsage):
            usage: NormalizedUsage = span["usage"]
            cost = calculate_cost_usd(usage, pricing)
            span["attributes"].update(usage.to_otel_attributes())
            span["attributes"]["harness.cost_usd"] = cost
            span["attributes"]["harness.cache_hit_ratio"] = round(usage.cache_hit_ratio, 4)
            span["budget_nudge"] = ledger.record_spend(cost)
```

---

## 8. Key Takeaways & Quick Self-Check

- **Model agents as nested Trace → Span trees:** Nest `invoke_agent` → `turn` → `chat` / `execute_tool` / child `invoke_agent`, separating `human.approval_wait` from tool time.
- **Adopt OpenTelemetry GenAI conventions (`gen_ai.*`):** Keeps instrumentation vendor-neutral across Langfuse, LangSmith, Datadog, Tempo, and OpenObserve.
- **Measure what moves the needle:** P50/P95 TTFT, latency breakdown, prompt cache hit ratio, tool failure rate, and **cost/tokens per resolved task**.
- **Normalize provider token counts first:** Distinguish inclusive (OpenAI/Gemini) vs. exclusive (Anthropic) input fields and bill reasoning tokens at output rates.
- **Enforce shared hierarchical kill switches:** One atomic ledger across parent and subagents, soft warning at 80%, hard abort at 100%.

### Quick Self-Check

1. **An Anthropic API call returns `input_tokens: 500`, `cache_creation_input_tokens: 1500`, and `cache_read_input_tokens: 8000`. What is the true prompt cache hit ratio?**
   <details><summary>Show Answer</summary>
   **80%** (`8,000 / 10,000`). Because Anthropic's `input_tokens` is *exclusive* of cached tokens, total input tokens is `500 + 1,500 + 8,000 = 10,000`. Dividing `8,000 / 500` by mistake would produce a bogus `1600%` hit ratio.
   </details>

2. **Why should `session_id` and `file_path` go on OpenTelemetry *spans* rather than *metrics* labels?**
   <details><summary>Show Answer</summary>
   Because they are **high-cardinality** values (millions of unique strings). Metrics backends create a separate time series for every unique combination of label values, so high-cardinality metric labels cause memory explosions and soaring bills. Spans and logs are designed to store per-request high-cardinality identifiers safely.
   </details>

3. **Your dashboard shows `execute_tool bash` P95 latency suddenly spiked from 1.2s to 38s, even though the commands themselves didn't get slower. What observability mistake likely caused this?**
   <details><summary>Show Answer</summary>
   The `execute_tool` span likely started *before* the human-in-the-loop permission prompt appeared, so 36 seconds of a developer reading the approval dialog got bundled into "tool execution latency." Split approval waiting into its own separate span (`human.approval_wait`) so infrastructure latency stays accurate.
   </details>

4. **Why is a soft budget threshold (e.g., 80%) valuable alongside a hard 100% kill switch?**
   <details><summary>Show Answer</summary>
   A hard kill switch guarantees you never overspend, but stopping abruptly mid-edit leaves the user with unfinished code and no summary. Injecting a soft warning at 80% gives the agent 1–2 turns to finish its current edit, run a quick verification test, and write a clean handoff summary before the hard cap trips.
   </details>

---

[← 37. Transcript Logging & Deterministic Replay](./37-transcript-logging-and-deterministic-replay.md) | [Table of Contents](../README.md) | [39. Model Routing & Rate-Limit Fallbacks →](./39-model-routing-and-rate-limit-fallbacks.md)
