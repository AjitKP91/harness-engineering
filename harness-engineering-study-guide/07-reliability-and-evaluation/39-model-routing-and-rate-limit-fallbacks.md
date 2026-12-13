> **Module 7: Reliability & Evaluation** | Prerequisites: Chapters 05, 08 & 38 | Reading Time: ~14 min
>
> [← 38. Telemetry, Tracing & Token/Cost Accounting](./38-telemetry-tracing-and-token-cost-accounting.md) | [Table of Contents](../README.md) | [40. Agent Evaluation Harnesses & Benchmarks →](./40-agent-evaluation-harnesses-and-benchmarks.md)

# 39. Model Routing & Rate-Limit Fallbacks

Once a harness serves dozens of developers, parallel subagents, and 50-turn sessions, hardcoding one model endpoint breaks in three ways: **overpaying** by sending tiny housekeeping calls to frontier reasoning models, **freezing users** on regional `429`/`529` hiccups, and **crashing with `400 Bad Request`** (or trashing prompt caches) when naively switching models mid-session. This chapter builds a resilient **model routing and failover layer**.

---

## 1. The Simple Idea

Running a busy restaurant kitchen relies on three instincts:
1. **Standard receiving bins (Provider Abstraction):** Unpack every supplier's crates into identical labeled bins before entering the kitchen.
2. **Right cook for the job (Tiered Routing):** Prep cooks peel potatoes; the \$120/hr head chef focuses on complex sauces.
3. **Backup suppliers without leaving a hot stove (Cache-Sticky Failover):** Switch farms if a truck stalls, but don't move half-cooked stew to a cold kitchen on every stir, and once moved, stay put so you don't reheat two ovens.

Without this layer, harnesses suffer **brittle vendor lock-in**, **3×–5× inflated spend and latency**, **HTTP 400 crashes** from foreign thinking signatures on failover, and **silent cache collapse** (90% → 33% under round-robin).

---

## 2. Why This Matters in a Real Agent Harness

One coding task can trigger **40–150 LLM calls** across main turns, compaction, titles, subagents, and classifiers:
- **Cloud Uptime:** Multi-region and multi-provider failover absorbs burst `429`s, Anthropic `529 Overloaded`, `503`s, and regional brownouts.
- **Unit Economics (3×–6× savings):** Frontier models cost **5×–25×** more than Haiku/Flash/mini; routing lightweight internal jobs to Tier 1 preserves frontier accuracy at sustainable cost.
- **Parallel Subagent Survival:** Five parallel subagents multiply immediate **ITPM** (Input Tokens Per Minute) by 5×; local token buckets prevent cascading `429` storms.

---

## 3. The Big Picture

Every request passes through one **Model Gateway / Router** handling tiering, cache-sticky deployment affinity, local token buckets, and provider translation:

```mermaid
flowchart TD
    A["Agent Loop / Subagent Request (Canonical Format)"] --> B["Tier Classifier (Fast / Workhorse / Frontier)"]
    B --> C["Candidate Deployment Chain (Ordered: Primary -> Alt Region -> Backup Model)"]
    C --> D["Cache-Aware Affinity Picker (Sticky session_id -> Warm Deployment)"]
    D --> E{"Local Token Bucket OK? (RPM, ITPM, OTPM)"}
    E -- "Yes" --> F["Provider Adapter (Translate Messages, Tools & Sanitize Thinking Blocks)"]
    E -- "No (Locally Throttled)" --> G["Next Healthy Deployment or Wait Short Delay"]
    G --> D
    F --> H["Upstream LLM API (Anthropic / OpenAI / Gemini / Bedrock / Vertex)"]
    H --> I{"Response Status?"}
    I -- "200 OK" --> J["Reconcile Actual Token Usage & Pin Session Affinity"]
    J --> K["Normalize Stream to Canonical Events"]
    I -- "429 Burst / 529 / 503 / Timeout" --> L["Trip Short Cooldown & Advance Fallback Chain"]
    L --> C
    I -- "429 Quota Exhausted / 401" --> M["Mark Account Exhausted (Skip Retries) & Fail Over"]
    M --> C
    I -- "400 Bad Request" --> N["Surface Bug or Compact Context (Do Not Failover Blindly)"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Provider Abstraction Layers (Canonical IR)

Major APIs diverge across six wire dimensions:

| Dimension | Anthropic Messages (`/v1/messages`) | OpenAI Responses (`/v1/responses`) | Google Gemini (`generateContent`) |
| :--- | :--- | :--- | :--- |
| **System Prompt** | Top-level `system` array (`cache_control`) | `instructions` string / `developer` role | Top-level `systemInstruction` |
| **Tool Definition** | `{name, description, input_schema}` | `{type: "function", ..., parameters, strict}` | `functionDeclarations` (OpenAPI 3.0 subset) |
| **Tool Call / Result** | `tool_use` (`id`) / `tool_result` (`tool_use_id`) | `function_call` / `function_call_output` (`call_id`) | `functionCall` / `functionResponse` |
| **Thinking / Reasoning** | `type: "thinking"` + cryptographic `signature` | Encapsulated encrypted `reasoning` items | `thought: true` + opaque `thought_signature` |
| **Prompt Caching** | Explicit `cache_control` breakpoints (≤ 4) | Automatic prefix + `prompt_cache_key` | Implicit prefix + `cachedContents` API |
| **Overload / Limits** | `429 rate_limit_error`, **`529 overloaded_error`** | `429 rate_limit_exceeded` vs. `insufficient_quota`, `503` | `429 RESOURCE_EXHAUSTED`, `503 UNAVAILABLE` |

Isolate those differences behind canonical Python dataclasses so the router and loop never parse vendor error strings:

```python
from dataclasses import dataclass
from typing import Any, Literal


@dataclass(frozen=True)
class TextPart:
    text: str
    type: Literal["text"] = "text"


@dataclass(frozen=True)
class ThinkingPart:
    text: str
    signature: str | None = None  # Bound strictly to ONE origin_provider + origin_model
    origin_provider: Literal["anthropic", "openai", "gemini"] | None = None
    origin_model: str | None = None
    type: Literal["thinking"] = "thinking"


@dataclass(frozen=True)
class ToolCallPart:
    id: str
    name: str
    arguments: dict[str, Any]
    type: Literal["tool_call"] = "tool_call"


@dataclass(frozen=True)
class ToolResultPart:
    tool_call_id: str
    name: str
    content: str
    is_error: bool = False
    type: Literal["tool_result"] = "tool_result"


ContentPart = TextPart | ThinkingPart | ToolCallPart | ToolResultPart


@dataclass(frozen=True)
class CanonicalMessage:
    role: Literal["user", "assistant"]
    parts: tuple[ContentPart, ...]


ErrorKind = Literal[
    "rate_limit_burst",   # 429 RPM/ITPM/OTPM -> retry or failover
    "quota_exhausted",    # 429 out of credits -> disable key & failover immediately
    "overloaded",         # 529 / 503 -> short cooldown & failover
    "context_too_long",   # 400 -> trigger compaction, not failover
    "auth_error",         # 401 / 403 -> bad credentials
    "invalid_request",    # 400 -> harness bug
    "transient_network",  # 500 / 502 / 504 / timeout
]


@dataclass(frozen=True)
class CanonicalError:
    kind: ErrorKind
    provider: str
    message: str
    retry_after_ms: int | None = None
    raw_status: int | None = None
```

### 4.2 Tiered Model Routing

| Tier | Typical Roles | Cost / Speed | Model Class |
| :--- | :--- | :--- | :--- |
| **Tier 0: Deterministic Code** | `ripgrep`, token counting, redaction, diff apply | Instant / \$0 | Plain code |
| **Tier 1: Fast & Cheap** | Titles, commits, summaries, read-only search subagents, classification | TTFT < 300 ms / 1× | Haiku / Flash / GPT-mini |
| **Tier 2: Workhorse Coding** | Feature code, unit tests, scoped refactors, debugging | ~5×–10× Tier 1 | Sonnet / mid-tier frontier |
| **Tier 3: Frontier Reasoning** | Architecture plans, race-condition bugs, security audits, complex refactors | ~15×–30× Tier 1 | Opus / Gemini Pro / o-series |

Prefer **Static Role Routing** (explicit `tier="fast"` vs. `"frontier"` per call site) as default, and **Dynamic Cascading** (try Tier 2, escalate to Tier 3 on test failure or doom loop) for bulk CI bots. **Cache rule:** Never alternate tiers inside one growing conversation; isolate Tier 1 inside side-calls or subagents (Ch. 26).

### 4.3 Handling `429`, Quota Exhaustion, Overload (`529`/`503`) & Outages

| Signal | Cause | Wrong Reaction | Right Reaction |
| :--- | :--- | :--- | :--- |
| **`429` + `Retry-After <= 5s`** | Short RPM/ITPM/OTPM burst | Abandon a warm 150k cache immediately | Sleep once & retry on same warm deployment; fail over if longer. |
| **`429` + `insufficient_quota`** | Out of credits / spend cap | Backoff retry the same empty account | **Fail fast:** disable credential (long cooldown) and fail over. |
| **`529 Overloaded` / `503`** | Saturated GPU cluster | Hammer cluster from 8 parallel subagents | 30–60s circuit-breaker cooldown; route to alt region (Vertex/Bedrock) or backup model. |
| **Aggregator `429` (`limit_source`)** | Shared upstream pool throttled | Assume own account banned | Inspect `error.metadata.limit_source`; switch upstream host for same weights. |
| **TCP Reset / DNS / `504`** | Regional outage (`us-east-1`) | Retry dead region every turn | Per-region circuit breaker after 2–3 failures; shift to `us-west-2`/`eu-west-1`. |

Read live quota headers on every `200 OK` (`anthropic-ratelimit-*-remaining`/`-reset`, `x-ratelimit-remaining-*`) to steer proactively *before* suffering a `429`.

### 4.4 Fallback Chains, Token Buckets & Prompt Cache Locality

1. **Multi-Dimensional Token Buckets (`RPM` + `ITPM` + `OTPM`):** Coding agents hit **ITPM** first (four 120k-token turns in a minute = 480k ITPM at only 4 RPM; note Anthropic cached reads often count less or zero against ITPM). Reserve estimated tokens pre-call, reconcile against real `usage` post-call, and store shared buckets in Redis (`router:{deployment_id}:itpm:{minute}`) for gateways.
2. **Ordered Fallback Chains (Smallest Behavioral Shift First):** Hop 0: brief same-deployment retry (≤ 5s) → Hop 1: same weights on alternate host/region (Anthropic Direct → Vertex → Bedrock) → Hop 2: same vendor sibling model → Hop 3: cross-vendor frontier fallback.
3. **Cache Locality & Hysteresis:** Prompt caches live on one specific provider/account/region GPU cluster. Pin `(session_id, tier)` to one deployment (plus OpenAI `prompt_cache_key`), and **update the sticky pin whenever failover succeeds** so Turn 19 does not flap back to Region A and pay a double cache-write penalty.

### 4.5 Cross-Model Handoff Pitfalls

1. **Thinking Signatures ("Strip & Re-Anchor"):** Anthropic `thinking` + `signature` (`signature_delta`), Gemini `thought_signature`, and OpenAI encrypted reasoning items are bound to their origin model; passing them cross-vendor triggers instant `400`. Keep untouched on same `(origin_provider, origin_model)`; **drop foreign thinking blocks** on cross-model failover while preserving visible `text`/`tool_call`/`tool_result` history plus a short re-anchor note.
2. **Tool-Call IDs & Schema Dialects:** Maintain a bidirectional ID map (`toolu_...` ↔ `call_...`) and compile canonical tool schemas to each vendor's dialect (OpenAI `strict: true` requiring `additionalProperties: false` and all keys in `required` vs. Gemini's OpenAPI subset).
3. **Convention Drift:** Keep tool schemas self-describing (Ch. 03) so models preferring search-and-replace vs. `apply_patch` or XML vs. Markdown transition smoothly.

### 4.6 Centralized AI Gateways & Open-Weight Self-Hosted Serving

At team or enterprise scale, point every harness `BASE_URL` at a shared **AI Gateway** (**LiteLLM Proxy**, **Portkey**, **Envoy AI Gateway**):
- **Virtual Keys & Auth:** Engineers hold scoped, revocable virtual tokens while real upstream API keys remain locked inside the gateway (Ch. 25).
- **Org-Wide Routing, Quotas & Caching:** Enforces team spend caps, global RPM/ITPM limits, multi-region failover, and optional gateway-level exact/semantic response caching.
- **Unified Compliance Logging:** Centralizes prompts, model versions, token buckets, and latencies for audits and chargebacks (Ch. 38).

**Serving Open-Weight Models (Ollama, vLLM, SGLang):** When routing privacy-sensitive, high-volume, or air-gapped workloads to self-hosted models: (1) enable prefix caching explicitly (**vLLM Automatic Prefix Caching** or **SGLang RadixAttention**) with sticky GPU-replica routing; (2) verify server-side tool-call parsers and guided decoding for parallel JSON calls (Ch. 03); (3) validate `pass@k` and `pass^k` (Ch. 40) before trusting open weights on long-horizon edits (they often excel on fast Tier-1 subagent jobs first).

---

## 5. How Real Harnesses Do It

- **LiteLLM Proxy & Router:** Normalizes 100+ providers, enforces in-memory/Redis `rpm`/`tpm`/`itpm`/`otpm`, cooldowns, `fallbacks`, `context_window_fallbacks` (routing oversized prompts to 1M-token models), cross-host `cache_control` translation, and cache-aware session affinity.
- **OpenRouter:** Managed multi-provider routing with `provider.order`, automatic failover across Direct/Bedrock/Vertex, sticky prompt-cache routing, and `error.metadata.limit_source`.
- **Vercel AI SDK (`LanguageModelV2` + `wrapLanguageModel`):** Powers OpenCode's multi-provider adapters and mid-session model switching.
- **Claude Code:** Routes internal helpers and fast `Explore` subagents to Haiku-class models while abstracting Direct, Bedrock, Vertex, and Microsoft Foundry transports.
- **Aider (`architect`/`editor`):** Pairs a frontier reasoning `architect` with a faster, cheaper `editor` model applying exact diffs.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Round-robin load balancing** | Alternates Regions A/B/A/B, crushing cache hit rate and inflating cost 5×–10×. | Pin `session_id` to one deployment via sticky affinity. |
| **Failover flapping** | Bouncing back to Region A right after warming Region B pays double cache-write tax. | Update the sticky pin on failover (hysteresis). |
| **Forwarding raw thinking signatures** | Foreign `signature`/`thought_signature` causes instant `400` on fallback. | Tag `origin_provider` + `origin_model` and Strip & Re-Anchor cross-model. |
| **Retrying exhausted quotas** | Backoff loops waste 60s on a dead `insufficient_quota` key. | Classify `quota_exhausted` separately and fail over immediately. |
| **RPM-only rate limiting** | 4 parallel 120k-token subagents blow ITPM despite low RPM. | Track `rpm`, `itpm`, and `otpm` buckets and sync with provider headers. |
| **Silent downgrade below safety floor** | Falling back from frontier to tiny model mid-migration introduces subtle bugs. | Fall back only to capability-equivalent peers, log visibly (Ch. 38), or escalate to human. |

---

## 7. Build It Yourself: Mini-Lab

This self-contained Python router implements continuous-refill `TokenBucket`s (RPM + ITPM with post-call refund reconciliation), cross-model `sanitize_history_for_deployment()` ("Strip & Re-Anchor"), and a cache-sticky `StickyFallbackRouter` with quota vs. burst cooldowns and failover hysteresis.

```python
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass
class TokenBucket:
    capacity_per_min: float
    tokens: float = field(init=False)
    last_refill: float = field(default_factory=time.monotonic)

    def __post_init__(self) -> None:
        self.tokens = self.capacity_per_min

    def _refill(self) -> None:
        now = time.monotonic()
        self.tokens = min(self.capacity_per_min, self.tokens + (now - self.last_refill) * (self.capacity_per_min / 60.0))
        self.last_refill = now

    def try_consume(self, amount: float) -> bool:
        self._refill()
        if self.tokens >= amount:
            self.tokens -= amount
            return True
        return False

    def refund(self, amount: float) -> None:
        self._refill()
        self.tokens = min(self.capacity_per_min, self.tokens + amount)


@dataclass
class Deployment:
    id: str
    provider: str
    model_family: str
    rpm_bucket: TokenBucket
    itpm_bucket: TokenBucket
    call_fn: Callable[[list[dict[str, Any]]], dict[str, Any]]
    cooldown_until: float = 0.0

    def is_healthy(self) -> bool:
        return time.monotonic() >= self.cooldown_until


class ProviderError(Exception):
    def __init__(self, kind: str, message: str, retry_after_s: float = 0.0) -> None:
        super().__init__(message)
        self.kind, self.retry_after_s = kind, retry_after_s


def sanitize_history_for_deployment(messages: list[dict[str, Any]], target: Deployment) -> list[dict[str, Any]]:
    """Keep exact thinking+signature for compatible models; Strip & Re-Anchor cross-model."""
    sanitized: list[dict[str, Any]] = []
    stripped_any = False
    for msg in messages:
        new_parts = []
        for part in msg["parts"]:
            if part["type"] == "thinking":
                if part.get("origin_provider") == target.provider and part.get("origin_model_family") == target.model_family:
                    new_parts.append(part)
                else:
                    stripped_any = True
            else:
                new_parts.append(part)
        if new_parts:
            sanitized.append({"role": msg["role"], "parts": new_parts})
    if stripped_any:
        sanitized.append({"role": "user", "parts": [{"type": "text", "text": "[System notice: Session handed off across models. Continue from prior tool results.]"}]})
    return sanitized


class StickyFallbackRouter:
    def __init__(self, tier_chains: dict[str, list[Deployment]]) -> None:
        self.tier_chains = tier_chains
        self.session_pins: dict[tuple[str, str], str] = {}

    def _ordered_candidates(self, session_id: str, tier: str) -> list[Deployment]:
        chain = self.tier_chains[tier]
        pinned_id = self.session_pins.get((session_id, tier))
        if not pinned_id:
            return chain
        return [d for d in chain if d.id == pinned_id] + [d for d in chain if d.id != pinned_id]

    def complete(self, session_id: str, tier: str, messages: list[dict[str, Any]], estimated_input_tokens: int) -> dict[str, Any]:
        last_error: Exception | None = None
        for dep in self._ordered_candidates(session_id, tier):
            if not dep.is_healthy() or not dep.rpm_bucket.try_consume(1):
                continue
            if not dep.itpm_bucket.try_consume(estimated_input_tokens):
                dep.rpm_bucket.refund(1)
                continue

            try:
                result = dep.call_fn(sanitize_history_for_deployment(messages, dep))
                actual_in = result.get("usage", {}).get("uncached_input_tokens", estimated_input_tokens)
                if actual_in < estimated_input_tokens:
                    dep.itpm_bucket.refund(estimated_input_tokens - actual_in)
                self.session_pins[(session_id, tier)] = dep.id  # Hysteresis: stay on new warm deployment
                return result
            except ProviderError as err:
                last_error = err
                if err.kind == "invalid_request":
                    raise
                if err.kind == "quota_exhausted":
                    dep.cooldown_until = time.monotonic() + 3600.0
                elif err.kind in ("rate_limit_burst", "overloaded"):
                    dep.cooldown_until = time.monotonic() + max(err.retry_after_s, 30.0)
        raise RuntimeError(f"All deployments exhausted for tier='{tier}': {last_error}")
```

**Extend this mini-lab:** Add an `otpm_bucket` reconciled from `output_tokens`, and a single short sleep (≤ 4s) when a pinned deployment hits a brief `rate_limit_burst` before abandoning its warm cache.

---

## 8. Key Takeaways & Quick Self-Check

- **Normalize at the edge:** Keep your core loop vendor-agnostic via canonical messages, tool schemas, and error buckets.
- **Match tier to cognitive load:** Isolate lightweight helper tasks on Tier-1 fast models; reserve frontier tiers for deep reasoning.
- **Rate-limit all three dimensions:** Track RPM, **ITPM**, and OTPM locally and sync against live provider headers.
- **Protect prompt-cache locality:** Pin `session_id` to one warm deployment and update that pin on failover (hysteresis) instead of flapping.
- **Sanitize thinking blocks cross-model & centralize at scale:** Strip foreign cryptographic signatures on cross-vendor handoffs, and use AI gateways (or vLLM/SGLang with prefix caching) for org-wide quotas and keys.

### Quick Self-Check

1. **Why does round-robin load balancing across two identical cloud regions (e.g., Bedrock `us-east-1` and `us-west-2`) hurt a coding agent's cost and latency?**
   <details>
   <summary>Show Answer</summary>
   Prompt caches (KV-cache state) are stored locally within each regional inference cluster and are not shared across regions. Alternating turns between `us-east-1` and `us-west-2` causes repeated cache misses and cache writes, eliminating the up-to-90% cached-read discount and dramatically increasing Time-To-First-Token (TTFT). Use sticky session affinity so one session stays on one warm region.
   </details>

2. **Your agent is on Turn 14 using Claude with extended thinking enabled. Anthropic returns `529 Overloaded`, and your router fails over to Gemini. Why does a naive pass-through router immediately crash with HTTP `400`, and how do you fix it?**
   <details>
   <summary>Show Answer</summary>
   Anthropic's `thinking` blocks contain a provider-specific cryptographic `signature` (and schema) that Gemini cannot validate or parse. Failing over across models requires a **"Strip & Re-Anchor"** step in your provider adapter: detect that the historical thinking blocks came from a different provider/model, drop the foreign thinking blocks and signatures, preserve the clean text/tool-call/tool-result history, and pass that clean history to the fallback model.
   </details>

3. **How should your router react differently to a `429` caused by `rate_limit_exceeded` (with `Retry-After: 2`) versus a `429` caused by `insufficient_quota`?**
   <details>
   <summary>Show Answer</summary>
   A `rate_limit_exceeded` error with a 2-second `Retry-After` is a temporary per-minute burst limit: sleeping 2 seconds and retrying on the same warm deployment preserves your prompt cache and succeeds immediately. An `insufficient_quota` error means the account is out of credits or hit a billing cap: retrying it will fail every time, so you must immediately mark that deployment disabled (long cooldown) and fail over to a backup account/provider or alert the user.
   </details>

4. **Why should a coding agent's local rate limiter track ITPM and OTPM in addition to RPM?**
   <details>
   <summary>Show Answer</summary>
   Coding agents have unusually large prompt contexts (50,000–200,000+ input tokens per turn) and often fan out parallel subagents. Even just 4 requests in a minute (far below a typical 50 RPM limit) can consume 600,000+ input tokens and breach the ITPM ceiling. Tracking RPM, ITPM, and OTPM together prevents parallel turns from stampeding the API into cascading `429` errors.
   </details>

---

[← 38. Telemetry, Tracing & Token/Cost Accounting](./38-telemetry-tracing-and-token-cost-accounting.md) | [Table of Contents](../README.md) | [40. Agent Evaluation Harnesses & Benchmarks →](./40-agent-evaluation-harnesses-and-benchmarks.md)
