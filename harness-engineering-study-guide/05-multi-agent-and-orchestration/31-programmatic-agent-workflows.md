> **Module 5: Multi-Agent & Orchestration** | Prerequisites: Chapters 04, 26–30 | Reading Time: ~12 min
>
> [← 30. Planning Mode & Task Tracking](./30-planning-mode-and-task-tracking.md) | [Table of Contents](../README.md) | [32. Lifecycle Hooks & Interceptors →](../06-extensibility-and-interfaces/32-lifecycle-hooks-and-interceptors.md)

# 31. Programmatic Agent Workflows

Open-ended autonomous loops shine when the path ahead is unknown. Yet when you need to migrate **60 React components**, run **4 specialized PR review lenses**, or triage **25 failing nightly tests**, a free-form loop forgets file #34, runs out of context by file #48, and varies its output schema. **Programmatic agent workflows** put deterministic code in charge of loops, concurrency, schemas, and retries while invoking targeted LLMs strictly for judgment.

---

## 1. The Simple Idea: A Modern Factory Assembly Line

A car factory does not tell one genius mechanic to wander a warehouse assembling 60 frames from memory. A **deterministic conveyor belt** guarantees every frame passes through Scan, Fit, Build, Laser Inspection, and Final Assembly in exact order with zero skipped units, while human specialists step in only where nuance and judgment matter.

In harness engineering: **code owns the skeleton (control flow, concurrency, schemas, retries); LLMs own the judgment (reasoning, synthesis, code generation).**

---

## 2. Why This Matters in a Real Agent Harness

Replacing a 100% deterministic `for` loop with a 95%-reliable LLM decision across 30 steps yields $0.95^{30} \approx 0.21$ (<1-in-4 chance of finishing without skipping or drifting!). Programmatic orchestration delivers five production wins:
1. **Zero skipped items:** A `for` loop or parallel `map` over 60 files cannot forget file #34.
2. **Lower token cost:** File #60 runs in a clean context without carrying diffs from files 1–59.
3. **Bounded concurrency:** Semaphores (`max_concurrency=5`) prevent API `429` storms.
4. **Machine-checkable contracts:** Validated JSON (Pydantic/Zod) eliminates fragile markdown parsing.
5. **Debuggability & resumability:** Log stage inputs/outputs, unit-test orchestration with mocks, and resume from checkpoints after outages.

---

## 3. The Big Picture

A canonical **Staged Fan-Out / Fan-In Workflow** restricts LLMs strictly to targeted patch generation and final summary synthesis:

```mermaid
flowchart LR
    Input["Repo + Migration Spec"] --> Discover["Stage 1: Deterministic Discovery (ripgrep / AST)"]
    Discover -->|"Exact list of N targets"| FanOut["Stage 2: Bounded Fan-Out (Semaphore = 5)"]

    subgraph ParallelWorkers["Isolated Map Workers (Fresh Context Each)"]
        W1["Target 1: LLM Patch -> Lint/Test -> Retry <= 2"]
        W2["Target 2: LLM Patch -> Lint/Test -> Retry <= 2"]
        WN["Target N: LLM Patch -> Lint/Test -> Retry <= 2"]
    end

    FanOut --> W1
    FanOut --> W2
    FanOut --> WN

    W1 -->|"Typed Result / Error"| FanIn["Stage 3: Partial-Failure Collector (Fan-In)"]
    W2 -->|"Typed Result / Error"| FanIn
    WN -->|"Typed Result / Error"| FanIn

    FanIn --> Suite["Stage 4: Deterministic Full Test Suite"]
    Suite --> Synth["Stage 5: Targeted LLM Summary / PR Description"]
    Synth --> Out["Final Report + Artifact"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Probabilistic LLM Control Flow vs. Deterministic Code Orchestration

Anthropic's *"Building Effective Agents"* draws a crisp line between **Workflows** (predefined code paths calling LLMs at specific nodes) and **Agents** (LLMs directing their own loop). Pick the lowest autonomy level that solves the job reliably:

| Level | Control Flow | Example | Predictability | Best When... |
| :--- | :--- | :--- | :--- | :--- |
| **1. Pure Script** | 100% Code | `prettier`, AST codemod | Highest / Cheapest | Mechanical rules needing no LLM. |
| **2. Programmatic Workflow** | Code stages + single LLM calls | Classify PR → 3 parallel lenses → aggregate | Very High | Steps & schemas are known upfront. |
| **3. Hybrid Workflow + Mini-Agents** | Code macro pipeline; mini-agents on fuzzy nodes | Fan out over 20 failing tests; 5-turn debug agent each | High / Bounded | Macro structure is fixed; each item needs local iteration. |
| **4. Open-Ended Agent** | LLM owns the entire loop | *"Figure out why checkout feels slow in prod"* | Variable | Path is genuinely unpredictable. |

> **Golden Rule:** Never ask an LLM to play traffic cop when a 10-line Python script can direct traffic deterministically.

### 4.2 Fan-Out / Fan-In Patterns (Map-Reduce Over Code)

**Split** targets deterministically → **Map** parallel isolated agents returning typed results → **Reduce** (deduplicate, rank, separate passes/failures). Three shapes dominate coding harnesses:
1. **Data Parallelism (same prompt, many targets):** Migrating 40 legacy API handlers, generating tests for 25 modules, or triaging 15 nightly CI failures.
2. **Perspective Parallelism / Sectioning (same target, many lenses):** Reviewing one PR through 4 isolated prompts simultaneously (**Security** injection/authz/secrets, **Correctness** edge cases/races/nulls, **Performance** N+1/allocations/blocking I/O, **API/Docs** breaking changes), avoiding attention dilution while a reducer merges overlapping hits.
3. **Best-of-N / Voting:** Running 3 independent agents (or models) on a high-stakes bug fix, running the test suite on each candidate, and selecting the cleanest passing diff.

### 4.3 Staged Pipelines (`Research → Design → Implement → Verify → Aggregate`)

Breaking complex work into phases separated by typed handoff objects enforces context hygiene by construction (Stage 3 never sees Stage 1's 18 dead-end files) and wraps Stage 3 ↔ Stage 4 in a bounded deterministic **Evaluator–Optimizer** retry loop (`max_attempts <= 3`):

```mermaid
flowchart TD
    S1["Stage 1: Research\noutputs: ResearchBrief (relevant_files, symbols, constraints)"]
    S2["Stage 2: Design\ninputs: ResearchBrief -> outputs: ChangePlan (file_edits[], risk_notes, test_plan)"]
    S3["Stage 3: Implement\ninputs: ChangePlan -> outputs: PatchResult (modified_files[], diff_summary)"]
    S4["Stage 4: Verify (deterministic pytest + mypy + ruff)\noutputs: VerifyReport (passed: bool, errors[])"]
    S5["Stage 5: Aggregate\ninputs: ChangePlan + PatchResult + VerifyReport -> FinalPRSummary"]

    S1 --> S2 --> S3 --> S4
    S4 -->|"not passed & retries under 3 (loop with errors)"| S3
    S4 -->|"passed"| S5
```

### 4.4 The Deterministic Sandwich Pattern

Wrap tiny, high-leverage LLM calls inside fast deterministic pre-work and post-work:

```mermaid
flowchart LR
    Pre["Deterministic Pre-Work\n(ripgrep, AST, git diff, pytest collection)"]
    LLM["Tiny, High-Leverage LLM Call\n(semantic judgment, patch synthesis, explanation)"]
    Post["Deterministic Post-Work\n(formatter, type-checker, unit tests, schema check)"]
    Pre --> LLM --> Post
```

Example: migrating deprecated `fetchUser()` calls across 500 files to `getUserProfile()`:

| Step | Naive All-LLM | Deterministic Sandwich |
| :--- | :--- | :--- |
| **Find call sites** | 12 grep turns (~60k tokens, may miss files) | `ripgrep --json "fetchUser\("` finds 100% in 40 ms (**0 tokens**) |
| **Extract context** | Reads full files (~120k tokens) | Python + Tree-sitter extracts enclosing function + imports (**~15k tokens**) |
| **Rewrite sites** | Long loop drifts across files | Parallel tiny LLM calls emit strict JSON patches |
| **Format & verify** | Asks LLM to eyeball style/types | `ruff format`, `mypy`, `pytest` deterministically (**0 tokens**; feed real errors on failure) |

Result: **80–95% lower token spend** and higher accuracy.

### 4.5 Concurrency Limits, Structured Return Contracts & Partial-Failure Handling

1. **Concurrency & Rate-Limit Control:** Never fire unbounded `asyncio.gather()` across 100 files. Bound with `asyncio.Semaphore` (4–10 for LLM calls; 2–4 for heavy builds/tests), per-item `asyncio.wait_for(..., timeout=120)`, and jittered backoff (Ch. 05 & 39).
2. **Structured Return Contracts:** Enforce strict JSON outputs (Ch. 03, Pydantic/Zod) with 1–2 validation-repair retries so Python branches on typed fields instead of vibes:

```json
{
  "target_file": "src/api/orders.py", "status": "migrated", "breaking_change": false,
  "findings": [{ "line": 42, "severity": "high", "category": "sql_injection", "summary": "Raw f-string in cursor.execute()", "suggested_fix": "Use parameterized %s placeholder" }],
  "confidence": 0.94
}
```

3. **Partial-Failure Handling:** Default `asyncio.gather(*tasks)` discards 29 wins if worker #17 throws! Wrap every worker in a typed `ok/error` envelope (or `return_exceptions=True`), stream each completed item to a **JSONL checkpoint** for idempotent reruns, and apply an explicit policy: **best-effort threshold** (e.g., `failed / total <= 0.1` for batch migrations/PR reviews) or **strict all-or-nothing** (release gates outputting full pass/fail diagnostics).

---

## 5. How Real Harnesses Do It

- **Anthropic's *"Building Effective Agents"*:** Standardized the five core workflow topologies: **Prompt Chaining**, **Routing**, **Parallelization (Sectioning & Voting)**, **Orchestrator–Workers**, and **Evaluator–Optimizer**.
- **LangGraph:** Models cyclic workflows (`implement → test → fix → test`) as typed state graphs checkpointable at every node boundary.
- **Temporal:** Provides durable execution recording every LLM call and tool result to an event log; crashing at step 47 of 60 replays 1–46 with zero duplicate API spend and resumes cleanly across multi-day human approvals.
- **PydanticAI:** Combines native Python `async/await` control flow with strict Pydantic output validation, dependency injection, and Temporal integration.
- **Harness-Native Workflow Runners (e.g., Antigravity `run_workflow`):** Expose lightweight Python primitives (`agent`, `parallel`, `pipeline`, `phase`, `call_tool`) inside the coding agent itself so it can script 50-file fan-outs without bloating its conversation history.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Unbounded fan-out (429 herd)** | Firing 80 parallel calls triggers rate-limit cascades slower than 5 workers. | Bound with an `asyncio.Semaphore` tuned to API quota and CPU cores. |
| **All-or-nothing `gather()`** | Worker #49 timing out discards 48 completed, paid-for results. | Catch per-worker exceptions into `WorkerOutcome` envelopes and checkpoint to JSONL incrementally. |
| **Free-text stage handoffs** | Regex breaks when a model adds a polite header, silently dropping findings. | Require JSON Schema / Pydantic contracts between every stage. |
| **Over-engineering open-ended work** | Forcing a mysterious prod outage into a rigid 7-stage pipeline fails on unexpected causes. | Reserve rigid workflows for predictable shapes; embed mini-agents or use an interactive agent for exploration. |
| **Unbounded verify retries** | `while not tests_pass:` loops 40 times on a missing system binary. | Cap retries (`max_attempts = 2–3`), separate infra vs. code errors, and abort on repeated identical errors. |

---

## 7. Build It Yourself: Mini-Lab

This runnable stdlib-only Python workflow demonstrates deterministic discovery, bounded concurrency (`asyncio.Semaphore`), per-item timeouts, a deterministic verification sandwich with bounded retries, partial-failure envelopes, and crash-resumable JSONL checkpointing.

```python
from __future__ import annotations

import asyncio
import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Optional


@dataclass(frozen=True)
class PatchProposal:
    file_path: str
    new_content: str
    summary: str


@dataclass(frozen=True)
class WorkerOutcome:
    file_path: str
    ok: bool
    attempts: int
    summary: str = ""
    error: Optional[str] = None


def discover_targets(files: dict[str, str], needle: str) -> list[str]:
    return sorted(path for path, body in files.items() if needle in body)


def deterministic_verify(proposal: PatchProposal) -> tuple[bool, str]:
    if "deprecated_call(" in proposal.new_content:
        return False, "LintError: deprecated_call() still present."
    if "SYNTAX_BUG" in proposal.new_content:
        return False, "SyntaxError: invalid token 'SYNTAX_BUG'."
    return True, "ok"


async def mock_llm_migrate(file_path: str, content: str, prior_error: Optional[str]) -> PatchProposal:
    await asyncio.sleep(0.05)
    if file_path == "src/flaky_timeout.py":
        await asyncio.sleep(5.0)
    if file_path == "src/unfixable.py":
        raise RuntimeError("Upstream 503 provider outage")
    if file_path == "src/needs_retry.py" and prior_error is None:
        return PatchProposal(file_path, "SYNTAX_BUG", "First attempt (broken)")
    return PatchProposal(file_path, content.replace("deprecated_call(", "modern_call("), "Migrated call")


async def process_one_target(
    file_path: str, original_content: str, sem: asyncio.Semaphore, max_attempts: int = 2, timeout_s: float = 0.5
) -> WorkerOutcome:
    async with sem:
        prior_error: Optional[str] = None
        for attempt in range(1, max_attempts + 1):
            try:
                proposal = await asyncio.wait_for(mock_llm_migrate(file_path, original_content, prior_error), timeout=timeout_s)
            except asyncio.TimeoutError:
                return WorkerOutcome(file_path, False, attempt, error=f"Timed out after {timeout_s}s")
            except Exception as exc:
                return WorkerOutcome(file_path, False, attempt, error=f"{type(exc).__name__}: {exc}")

            passed, verify_msg = deterministic_verify(proposal)
            if passed:
                return WorkerOutcome(file_path, True, attempt, summary=proposal.summary)
            prior_error = verify_msg
        return WorkerOutcome(file_path, False, max_attempts, error=f"Verification failed: {prior_error}")


async def run_migration_workflow(repo_files: dict[str, str], checkpoint_path: Path, max_concurrency: int = 3) -> dict[str, object]:
    completed: dict[str, WorkerOutcome] = {}
    if checkpoint_path.exists():
        for line in checkpoint_path.read_text(encoding="utf-8").splitlines():
            data = json.loads(line)
            if data.get("ok"):
                completed[data["file_path"]] = WorkerOutcome(**data)

    targets = discover_targets(repo_files, needle="deprecated_call(")
    remaining = [f for f in targets if f not in completed]
    sem = asyncio.Semaphore(max_concurrency)
    tasks = [process_one_target(f, repo_files[f], sem) for f in remaining]

    fresh_outcomes: list[WorkerOutcome] = []
    checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
    with checkpoint_path.open("a", encoding="utf-8") as ckpt:
        for coro in asyncio.as_completed(tasks):
            outcome = await coro
            fresh_outcomes.append(outcome)
            ckpt.write(json.dumps(asdict(outcome)) + "\n")
            ckpt.flush()

    all_outcomes = list(completed.values()) + fresh_outcomes
    return {
        "total_discovered": len(targets),
        "skipped_from_checkpoint": len(completed),
        "succeeded": [asdict(o) for o in all_outcomes if o.ok],
        "failed": [asdict(o) for o in all_outcomes if not o.ok],
    }


async def main() -> None:
    fake_repo = {
        "src/clean.py": "def ok(): return modern_call(1)",
        "src/orders.py": "def buy(): return deprecated_call(1)",
        "src/billing.py": "def bill(): return deprecated_call(2)",
        "src/needs_retry.py": "def x(): return deprecated_call(3)",
        "src/flaky_timeout.py": "def y(): return deprecated_call(4)",
        "src/unfixable.py": "def z(): return deprecated_call(5)",
    }
    ckpt = Path("/tmp/demo_workflow/checkpoint.jsonl")
    if ckpt.exists():
        ckpt.unlink()
    print(json.dumps(await run_migration_workflow(fake_repo, ckpt, max_concurrency=3), indent=2))


if __name__ == "__main__":
    asyncio.run(main())
```

---

## 8. Key Takeaways & Quick Self-Check

- **Code for control flow, LLMs for judgment:** Put loops, branching, concurrency, and retries in deterministic code whenever the macro structure is known.
- **Fan-Out / Fan-In scales breadth cleanly:** Deterministic split + isolated parallel workers + structured reduction eliminates skipped items and context bloat.
- **Build Deterministic Sandwiches:** Pre-filter with fast CLI/AST tools and post-verify with real compilers, linters, and test runners inside bounded retry loops.
- **Engineer for partial failure:** Bound concurrency with semaphores, set per-item timeouts, validate structured contracts, wrap outcomes in `ok/error` envelopes, and checkpoint to JSONL incrementally.
- **Keep autonomy where it belongs:** Use interactive or embedded mini-agents for genuinely open-ended exploration.

### Quick Self-Check

1. **In Anthropic's *"Building Effective Agents"* taxonomy, what is the core difference between a *Workflow* and an *Agent*?**
   <details><summary>Show Answer</summary>
   In a **Workflow**, predefined code controls the sequence of LLM calls, branches, loops, and tool invocations: the LLM only fills in semantic steps. In an **Agent**, the LLM itself dynamically decides which tools to call and what steps to take next based on observations from its environment.
   </details>

2. **Why is running 4 focused parallel review lenses (security, performance, correctness, API compatibility) over a PR often better than one comprehensive prompt asking an agent to "review everything"?**
   <details><summary>Show Answer</summary>
   A single "review everything" prompt splits the model's attention across competing concerns, leading to shallow or missed findings. Four parallel lenses run in isolated contexts with sharp, non-overlapping rubrics and structured return schemas, making each lens deeper while a deterministic fan-in reducer merges and deduplicates the results.
   </details>

3. **What goes wrong if you run `await asyncio.gather(*[worker(f) for f in 50_files])` without a semaphore and without `return_exceptions=True` (or per-worker error envelopes)?**
   <details><summary>Show Answer</summary>
   Two bugs happen at once: (1) Without a semaphore, firing 50 simultaneous LLM/test calls triggers API `429` rate-limit cascades and local CPU exhaustion. (2) Without per-worker exception handling, a single transient error on file #42 aborts `gather()` and throws away all 41 successfully completed results.
   </details>

4. **Why do production teams sometimes pair a type-safe agent library like PydanticAI with a durable execution engine like Temporal?**
   <details><summary>Show Answer</summary>
   They solve complementary layers: PydanticAI enforces strict runtime schema validation and clean Python ergonomics for each individual LLM call or mini-agent, while Temporal guarantees infrastructure durability; replaying event history after a server crash or a multi-day human approval pause without re-running already-paid LLM calls or repeating side effects.
   </details>

---

[← 30. Planning Mode & Task Tracking](./30-planning-mode-and-task-tracking.md) | [Table of Contents](../README.md) | [32. Lifecycle Hooks & Interceptors →](../06-extensibility-and-interfaces/32-lifecycle-hooks-and-interceptors.md)
