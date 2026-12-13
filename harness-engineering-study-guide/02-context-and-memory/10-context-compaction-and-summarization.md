> **Module 2: Context & Memory** | Prerequisites: Chapters 07–09 | Reading Time: ~13 min
>
> [← 09. Context Window Budgeting](./09-context-window-budgeting.md) | [Table of Contents](../README.md) | [11. Tool Output Truncation & Artifact Offloading →](./11-tool-output-truncation-and-artifact-offloading.md)

# 10. Context Compaction & Summarization

In Chapter 09, you built budget watermarks. Now the alarm fires: 45 tool calls into a refactor, your context window hits 80% capacity and the task is only halfway done. You need to shrink active history without losing original constraints, breaking API tool-call pairs, or wrecking prompt caching. That craft is **context compaction**.

---

## 1. The Simple Idea: Cleaning an Incident War-Room Whiteboard

Imagine a 6-hour production outage. By hour three, the incident desk is buried under 80 old log printouts, failed hypotheses, and sticky notes. There are three ways to clear space:
1. **Bad way (FIFO shredding):** Throw away the oldest half of the stack and accidentally shred the very first note warning *"Do NOT restart the primary billing DB!"*
2. **Light tidy (Micro-Compaction):** Keep the engineer's decisions intact, but pull out 30 bulky raw log printouts from resolved steps and leave short index cards: *"Checked `auth.py` lines 1–420; full file on disk."*
3. **Shift handoff (Full Summarization):** When even the cards fill the desk, write a crisp **one-page shift handoff memo** (goal, constraints, completed checks, modified files, ruled-out paths, active error, next steps), archive the full raw binder in a filing cabinet, and continue with the memo + the last 10 minutes of active notes.

**Key terms:** **Compaction** shrinks active prompt history; **FIFO** blindly drops oldest messages; **Micro-Compaction** deterministically replaces bulky old tool bodies with short stubs (zero extra LLM call); **Full Summarization** folds older turns into a structured LLM handoff; **Invariants** are structural rules you must never violate (e.g., paired `tool_use`/`tool_result`); the **Transcript** is the immutable full log saved on disk separate from the compacted prompt view.

---

## 2. Why This Matters in a Real Agent Harness

Real coding tasks run 30–150 tool calls (1k–15k tokens per read or test log):
- **Long-horizon reliability:** Turns a 200k window into an agent coherent across millions of cumulative tokens without `context_length_exceeded` crashes.
- **Signal-to-noise (fighting context rot):** Removes obsolete stack traces, failed dead ends, and stale file dumps.
- **Prompt cache economics (Ch. 08):** Compacting *every turn* destroys prefix caching (0% hits); compacting **infrequently with hysteresis** (e.g., 85% down to ~30%) pays one cache write then earns 20–40 cheap cache-hit turns.
- **Faster latency:** Scanning 25k tokens streams noticeably faster than scanning 180k tokens.

---

## 3. The Big Picture

Prefer **reversible, deterministic cleanup first**; invoke lossy LLM summarization only when needed; never overwrite the immutable on-disk transcript:

```mermaid
flowchart TD
    A["Active Message History + New Tool Result"] --> B["Check Token Budget (Ch. 09)"]
    B -->|"Below Soft Threshold (< 70%)"| C["Send As-Is (Preserve Prompt Cache)"]
    B -->|"Soft Threshold Hit (70% - 85%)"| D["Tier 1: Micro-Compaction (Deterministic)"]
    D --> E["Replace Old tool_result Bodies With Restorable Stubs"]
    E --> F{"Below Target Budget Now?"}
    F -->|"Yes"| G["Continue Loop (Zero Extra LLM Call)"]
    F -->|"No / Hard Threshold Hit (> 85%)"| H["Tier 2: Full LLM Summarization"]
    H --> I["1. Archive Full Raw Turns to Disk Transcript"]
    I --> J["2. Find Safe Split Point (Never Split tool_use/tool_result)"]
    J --> K["3. Summarize Older Segment Using Structured Template"]
    K --> L["4. Rebuild Context: System + Anchors + Summary + Verbatim Tail"]
    L --> M["Resume Agent Loop With Fresh Headroom"]
```

---

## 4. Deep Dive

### 4.1 Why Naive FIFO Dropping Destroys Agent Coherence

Dropping `messages.pop(1)` in a loop fails catastrophically for four reasons:
1. **First-turn amnesia:** Deletes the opening user prompt holding acceptance criteria and negative constraints (*"Do NOT change public signatures or add dependencies"*).
2. **Broken protocol pairs (`HTTP 400`):** Pops an assistant `tool_use` while leaving an orphaned `tool_result` behind.
3. **Oscillating dead ends:** Drops turns 4–8 explaining why Approach A failed, so on turn 35 the agent retries Approach A and re-introduces the bug.
4. **Total prompt-cache destruction:** Shifting index 1 on every turn drops KV cache hits to **0%**, multiplying cost 5x–10x.

---

### 4.2 Two-Tier Compaction: Micro-Compaction vs. Full Summarization

In coding sessions, **70%–90% of context tokens are raw tool outputs** (file reads, `grep` results, test logs) and large file-write inputs.

- **Tier 1 (Micro-Compaction, deterministic & restorable):** Leaves recent turns and assistant reasoning untouched, replacing older bulky `tool_result` bodies (and huge old `write_file` inputs) with tiny pointers (`"[Cleared old tool result: read_file('src/auth.py', lines 1-420). Re-read from disk if needed.]"`, a ~99% token reduction). Because the source file or scratch artifact (Ch. 11) still lives on disk, this is **reversible/restorable compression** (a pattern popularized by Manus).
- **Tier 2 (Full LLM Summarization):** When even stubs and reasoning cross the hard threshold, partition into an older segment + verbatim recent tail, summarize the older segment with a structured handoff template, archive raw turns to disk, and rebuild `[System] + [Anchors] + [Summary] + [Recent Verbatim Tail]`.

| Strategy | Extra LLM Call? | Preserves Constraints? | Reversible? | Prompt Cache Impact | Best Used When |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Naive FIFO Drop** | No | No | No | Terrible (0% hits) | **Never** in an agent |
| **Micro-Compaction** | No (pure code) | Yes | Yes (file-backed) | Good when batched at thresholds | First defense (70–85% full) |
| **Full Summarization** | Yes (1 call) | Yes (with template) | Partially (archive searchable) | Good (1 reset → many hits) | Second defense (>85%) or `/compact` |
| **Provider Server-Side** | API-managed | Provider-managed | Opaque (OpenAI) or typed block (Anthropic) | Provider-optimized | Native Anthropic/OpenAI compaction APIs |

---

### 4.3 Structured Summary Templates (What Must Survive)

Asking *"Summarize our conversation"* produces vague book-report prose that forgets exact file paths, error lines, and negative constraints. Enforce a strict **6-section shift-handoff template**:

```xml
<goal_and_constraints>
- Primary objective + verbatim "do NOT" rules (e.g., no new deps, keep public API).
</goal_and_constraints>
<completed_work>
- Verified milestones with command/test proof (e.g., pytest exit 0).
</completed_work>
<modified_files>
- Exact relative paths -> changes made and current status.
</modified_files>
<decisions_and_rejected_paths>
- Key design choices and approaches already ruled out (prevents repeating dead ends).
</decisions_and_rejected_paths>
<open_errors_and_blockers>
- Exact failing command, error message, file:line, and hypothesis (or "None").
</open_errors_and_blockers>
<next_steps>
- Concrete ordered next actions to execute immediately.
</next_steps>
```

> **Pro tip (Deterministic Grounding):** Don't rely solely on the LLM to remember edited files. Run `git status --short` (or read your harness edit ledger) and inject the verified modified-file list + raw transcript path directly into the handoff header.

---

### 4.4 The 5 Structural Invariants of Safe Compaction

1. **Never split `tool_use` / `tool_result` pairs:** An assistant `tool_use` and its immediately following `tool_result` message form an atomic unit. Snap every split point backward past any `tool_result` or preceding `tool_use` so the kept tail never starts with an orphan `tool_result` (`HTTP 400`).
2. **Protect a verbatim recent tail ("working set"):** Keep the most recent **15k–25k tokens** (or last 4–6 turns) untouched so the agent doesn't immediately re-read the file it inspected 2 seconds ago.
3. **Pin non-negotiable anchors:** Never compact away the system prompt, repo rules (`AGENTS.md`/`CLAUDE.md`), active task checklist (Ch. 30), or user constraints.
4. **Preserve role alternation & clean reasoning blocks:** Ensure valid `user → assistant → user` alternation after inserting the handoff block, and cleanly strip old hidden thinking/signature blocks from compacted turns rather than leaving malformed reasoning blocks attached.
5. **Never mutate the permanent transcript:** Keep the full uncompacted JSONL session log intact on disk (Ch. 37) for undo, replay, and searchable archive lookup; compaction only builds a new active prompt view (or appends a `compaction_checkpoint` record).

---

### 4.5 Five Compaction Failure Modes & Defenses

| Failure Mode | What Goes Wrong | Defense |
| :--- | :--- | :--- |
| **1. "Telephone Game" Drift (3–4+ compactions)** | Summaries of summaries blur inspected files into edited files or hypotheses into facts. | Distinguish Verified Facts vs. Hypotheses in template; inject deterministic `git diff --stat` / edit ledger on every compaction; link searchable disk transcript. |
| **2. Repeated Re-Reading ("Amnesia Tax")** | Over-aggressive micro-compaction clears `config.py` and forces 3+ re-reads of the same file. | Protect recent 6–10 turns & recently edited files; use informative stubs (`310 lines, exports: loadConfig`); track re-read telemetry (Ch. 38). |
| **3. Silent Constraint Loss** | Turn-1 constraints (*"Keep Python 3.10 compat"*) fade after 2 compactions. | Dedicate `<goal_and_constraints>` at the top and re-inject pinned user constraints into every compaction prompt. |
| **4. Compaction Overflow Deadlock** | At 198k/200k tokens, adding the summarizer prompt + output reserve hits 203k → compaction itself fails with `400`! | Trigger at 75–85% (leaving 20k–30k margin); run emergency aggressive micro-compaction before summarizing; add a chunked map-reduce fallback if still oversized. |
| **5. Cache-Thrashing Compaction** | Compacting 100k → 98k re-triggers on the very next turn, busting cache every turn. | Enforce strong **hysteresis**: trigger at ~80–85% and compress all the way down to **25–35%**. |

---

## 5. How Real Harnesses Do It

- **Anthropic Server-Side Context Editing & Compaction:** Provides native `context_management` strategies in the Messages API (`clear_tool_uses_20250919` for server-side micro-compaction and `compact_20260112` for automatic typed compaction blocks above 50k+ tokens).
- **Claude Code (`auto-compact` & `/compact`):** Runs two-tier compaction (clearing old tool outputs first, then structured summarization), exposes `/context` and `/autocompact`, and supports targeted manual `/compact <focus instructions>`.
- **OpenAI Responses API Compaction:** Offers both an explicit `POST /v1/responses/compact` endpoint returning encrypted opaque compaction items and automatic server-side compaction via `context_management` (`compact_threshold`), recommending infrequent structural compaction to keep cache discounts.
- **Manus AI:** Uses dual full-on-disk / compact-in-history representations so micro-compaction collapses older tool calls into restorable file paths with zero permanent loss.
- **Cursor:** Writes full pre-compaction history to a local searchable file so the agent can `grep` or read exact past quotes if needed post-compaction.
- **LangChain Deep Agents & OpenCode:** Combine scratch-file offloading (Ch. 11), deterministic old tool-result pruning while protecting recent tail turns, and structured LLM summarization fallback.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Using a tiny weak model to summarize hard multi-file debugging | Test summarizer fidelity on real long-horizon eval trajectories (Ch. 40); don't drop subtle invariants to save pennies. |
| Compacting mid-turn between `tool_use` and `tool_result` | Finish the active tool batch, append all `tool_result`s, and compact only at clean turn boundaries. |
| Triggering compaction at 97% full | Trigger at 75–85% with emergency micro-compaction + map-reduce fallback to prevent Overflow Deadlock. |
| Overwriting raw session history in RAM/disk | Archive raw turns to JSONL before replacing active prompt messages so undo/replay (Ch. 36–37) stay intact. |
| Trimming only 1–2% below threshold | Apply strong hysteresis (compact down to 25–35%) so prompt cache stays hot for dozens of turns. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python Two-Tier Safe Context Compactor** combining Tier-1 deterministic micro-compaction, `find_safe_split_index()` (preserving `tool_use`/`tool_result` pairs), disk archival, deterministic `modified_files` grounding, valid role alternation, and Tier-2 structured summarization.

```python
from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, Callable

SUMMARY_PROMPT = """Compact the older engineering transcript into a factual handoff.
Use EXACTLY these XML sections (preserve paths, symbols, commands, exit codes, and constraints):
<goal_and_constraints>...</goal_and_constraints>
<completed_work>...</completed_work>
<modified_files>...</modified_files>
<decisions_and_rejected_paths>...</decisions_and_rejected_paths>
<open_errors_and_blockers>...</open_errors_and_blockers>
<next_steps>...</next_steps>"""


def estimate_tokens(obj: Any) -> int:
    return max(1, len(json.dumps(obj, ensure_ascii=False)) // 4)


def is_tool_result_msg(msg: dict[str, Any]) -> bool:
    if msg.get("role") == "tool":
        return True
    content = msg.get("content")
    return isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)


def has_tool_use(msg: dict[str, Any]) -> bool:
    content = msg.get("content")
    return msg.get("role") == "assistant" and isinstance(content, list) and any(
        isinstance(b, dict) and b.get("type") == "tool_use" for b in content
    )


def micro_compact(
    messages: list[dict[str, Any]], protect_last_n: int = 6, min_chars: int = 400
) -> tuple[list[dict[str, Any]], int]:
    """Tier 1: Replace bulky old tool_result payloads with restorable stubs (no mutation)."""
    result = copy.deepcopy(messages)
    cutoff = max(0, len(result) - protect_last_n)
    before = estimate_tokens(result)

    tool_lookup: dict[str, str] = {}
    for msg in result:
        if msg.get("role") == "assistant" and isinstance(msg.get("content"), list):
            for b in msg["content"]:
                if isinstance(b, dict) and b.get("type") == "tool_use":
                    inp = b.get("input", {})
                    hint = inp.get("path") or inp.get("command") or ""
                    tool_lookup[b["id"]] = f"{b.get('name', 'tool')}({hint!r})" if hint else b.get("name", "tool")

    for msg in result[:cutoff]:
        if not isinstance(msg.get("content"), list):
            continue
        for b in msg["content"]:
            if isinstance(b, dict) and b.get("type") == "tool_result":
                raw = str(b.get("content", ""))
                if len(raw) >= min_chars and not raw.startswith("[Cleared"):
                    label = tool_lookup.get(b.get("tool_use_id", ""), "tool_call")
                    b["content"] = (
                        f"[Cleared old tool result for {label}: {raw.count(chr(10)) + 1} lines / "
                        f"{len(raw)} chars. Re-read from disk if exact contents are needed.]"
                    )
    return result, before - estimate_tokens(result)


def find_safe_split_index(messages: list[dict[str, Any]], keep_recent_tokens: int) -> int:
    """Keep recent tokens verbatim while NEVER splitting a tool_use / tool_result pair."""
    if len(messages) <= 2:
        return 0
    tail_tokens, split_idx = 0, len(messages)
    for i in range(len(messages) - 1, -1, -1):
        t = estimate_tokens(messages[i])
        if tail_tokens + t > keep_recent_tokens and split_idx < len(messages):
            break
        tail_tokens += t
        split_idx = i
    while split_idx > 0 and (is_tool_result_msg(messages[split_idx]) or has_tool_use(messages[split_idx - 1])):
        split_idx -= 1
    return split_idx


def compact_if_needed(
    messages: list[dict[str, Any]],
    *,
    soft_limit: int,
    hard_limit: int,
    keep_recent_tokens: int,
    archive_path: Path,
    verified_modified_files: list[str],
    call_summarizer: Callable[[str, str], str],
) -> tuple[list[dict[str, Any]], str]:
    """Two-tier compaction controller returning (next_active_messages, action_taken)."""
    if estimate_tokens(messages) < soft_limit:
        return messages, "noop"

    # Tier 1: Deterministic micro-compaction
    pruned, saved = micro_compact(messages)
    if estimate_tokens(pruned) < hard_limit:
        return pruned, f"micro_compact (saved ~{saved} tokens)"

    # Tier 2: Full structured summarization
    split_idx = find_safe_split_index(pruned, keep_recent_tokens)
    if split_idx == 0:
        return pruned, "micro_compact_only (tail too large to split safely)"

    older, recent_tail = pruned[:split_idx], pruned[split_idx:]

    # Archive uncompacted raw turns to disk first (Invariant 5)
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    with archive_path.open("a", encoding="utf-8") as fh:
        for msg in messages[:split_idx]:
            fh.write(json.dumps(msg, ensure_ascii=False) + "\n")

    summary_xml = call_summarizer(SUMMARY_PROMPT, json.dumps(older, indent=2, ensure_ascii=False))
    files_note = ", ".join(verified_modified_files) or "None"
    handoff = (
        f"[COMPACTED SESSION HANDOFF: {len(older)} earlier messages archived]\n"
        f"Raw transcript archive (searchable via grep/read_file): {archive_path}\n"
        f"Harness-verified modified files: {files_note}\n\n{summary_xml}"
    )

    compacted: list[dict[str, Any]] = [{"role": "user", "content": handoff}]
    if recent_tail and recent_tail[0].get("role") == "user":
        compacted.append({"role": "assistant", "content": "Understood. Continuing from the handoff and recent turns."})
    compacted.extend(recent_tail)
    return compacted, f"full_compaction (folded {len(older)} messages)"
```

---

## 8. Key Takeaways & Quick Self-Check

### Key Takeaways
- **Never use naive FIFO message dropping:** It erases initial constraints, breaks `tool_use`/`tool_result` pairs, and destroys prompt caching on every turn.
- **Compact in two tiers:** Run deterministic **micro-compaction** first (restorable stubs), and invoke **full LLM summarization** only at the hard threshold.
- **Use a structured 6-section handoff template** grounded with deterministic harness facts (`git status`) and a searchable disk archive pointer.
- **Enforce all five structural invariants:** Never split tool pairs, keep a verbatim recent tail, pin anchors, preserve role alternation/clean reasoning blocks, and never mutate the raw transcript.
- **Keep headroom + hysteresis** so compaction itself never deadlocks on a full window and prompt cache stays hot afterward.

### Quick Self-Check

1. **Why can running micro-compaction on *every single turn* actually increase your LLM API bill?**
   <details>
   <summary>Show Answer</summary>
   Prompt caching requires the prefix of your message array to stay byte-for-byte identical across turns. Editing an earlier <code>tool_result</code> on every turn invalidates the cached prefix every turn, replacing 80–90% cache discounts with full uncached input costs. Batching micro-compaction at thresholds with hysteresis gives both smaller prompts and high cache hits.
   </details>

2. **What happens if a compaction split boundary lands right between an assistant `tool_use` message and its `tool_result` message?**
   <details>
   <summary>Show Answer</summary>
   The kept recent tail starts with an orphaned <code>tool_result</code> referencing a missing <code>tool_use_id</code>. Provider APIs (Anthropic, OpenAI, Gemini) reject the next request with HTTP <code>400</code>. Always snap split boundaries so each <code>tool_use</code> and its matching <code>tool_result</code> stay together as an atomic unit.
   </details>

3. **What makes Manus-style micro-compaction "restorable (reversible) compression" compared to full LLM summarization?**
   <details>
   <summary>Show Answer</summary>
   Full summarization is lossy (line numbers or subtle details can vanish). Restorable compression removes bulky payloads from context while keeping a compact pointer to the source file or offloaded artifact on disk, so the agent can retrieve omitted details on demand with zero permanent information loss.
   </details>

4. **Why is repeated compaction (4+ times in a long session) vulnerable to drift, and how do you defend against it?**
   <details>
   <summary>Show Answer</summary>
   Each pass summarizes the prior summary ("telephone game"), turning hypotheses into facts and drifting out of sync with disk. Defend by (a) using a structured template with a dedicated <code>&lt;goal_and_constraints&gt;</code> section, (b) injecting deterministic harness facts (<code>git diff --stat</code>, edited files) on every pass, and (c) archiving the raw transcript on disk so the agent can <code>grep</code> exact history.
   </details>

---

[← 09. Context Window Budgeting](./09-context-window-budgeting.md) | [Table of Contents](../README.md) | [11. Tool Output Truncation & Artifact Offloading →](./11-tool-output-truncation-and-artifact-offloading.md)
