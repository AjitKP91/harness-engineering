> **Module 5: Multi-Agent & Orchestration** | Prerequisites: Modules 1–2 | Reading Time: ~12 min
>
> [← 25. Secret & Credential Isolation](../04-sandboxing-and-security/25-secret-and-credential-isolation.md) | [Table of Contents](../README.md) | [27. Workspace Isolation (Git Worktrees / Ephemeral Clones) →](./27-workspace-isolation-git-worktrees-ephemeral-clones.md)

# 26. Subagent Spawning & Context Isolation

A single well-built agent handles focused work cleanly, yet multi-subsystem tasks ("audit billing, auth, and webhooks for race conditions, check the React checkout flow, fix every issue, and run tests") quickly bury one context window under **135,000+ tokens** of dead-end `ripgrep` hits, raw files, and DOM snapshots. **Subagent spawning and context isolation** solves this by letting a focused parent delegate noisy work to isolated child agents.

---

## 1. The Simple Idea: The Tech Lead and the Clean Whiteboards

Picture a tech lead planning a migration:
- **Without delegation:** They drag 80 binders from four buildings onto one tiny desk, half of them irrelevant, burying their checklist and slowing every decision.
- **With subagents:** The tech lead keeps a clean desk and dispatches three specialists into rooms with fresh whiteboards. Specialist A inspects `billing/` and returns a 1-page memo citing `billing/charge.py:114` and `billing/refund.py:88`; Specialist B confirms `auth/tokens.py:42` uses a Redis lock; Specialist C returns a concise browser bug report. All 80 binders stay behind in those rooms.

Without subagents, four failures compound:
1. **Context rot:** Dead-end searches and logs dilute attention across the rest of the session.
2. **Quadratic token bills:** Re-reading 100k stale tokens over 30 turns burns **3,000,000 input tokens**, adding latency and triggering lossy compaction early (Ch. 10).
3. **Sequential bottlenecks:** One loop inspects modules serially instead of concurrently.
4. **Over-privileged exploration:** A single agent researching untrusted files still carries `edit_file`, `run_command`, and `git push` (widening prompt-injection blast radius, Ch. 24).

---

## 2. Why This Matters in a Real Agent Harness

Subagents are a **systems-engineering primitive** (like spawning a child process with private memory), not roleplay personas. They improve four metrics:
1. **Reasoning Quality (Signal-to-Noise):** Keeps the parent window lean so instruction following stays sharp across long sessions (Ch. 09).
2. **Wall-Clock Speed:** Sweeping 3 subsystems or running 4 independent reviews concurrently cuts a 10-minute serial task to ~2 minutes.
3. **Model Tiering:** Fast, cheap models (Haiku, Flash, Mini) run 25 `grep`/`read_file` calls for pennies and hand an 800-token summary to a frontier parent.
4. **Least-Privilege Security:** Read-only researchers physically omit write and shell tools.

> **Token economics reality check:** Anthropic's multi-agent research shows parallel subagents can spend **3× to 15× more total tokens** than a single linear chat because each child builds its own context. Delegate when task complexity, context hygiene, or wall-clock parallelism earns that spend, not for trivial 1-file edits.

---

## 3. The Big Picture

Raw intermediate tool noise stays inside each subagent's private window; only high-signal summaries flow back to the parent:

```mermaid
flowchart TD
    USER["User Request: Audit 3 services, fix bugs, verify UI"] --> PARENT["Parent Agent (Frontier Model, Clean Context Window)"]

    PARENT -->|"Brief 1 (depth=1)"| SUB1["Subagent: Read-Only Researcher (Fast Model) | Tools: read, grep, glob"]
    PARENT -->|"Brief 2 (depth=1)"| SUB2["Subagent: Browser Operator (Fast/Vision Model) | Tools: browser_* only"]

    SUB1 -->|"40k tokens of raw grep & files stay isolated here"| MEM1["Isolated Context Window A (discarded or archived)"]
    SUB2 -->|"25k tokens of DOM & screenshots stay isolated here"| MEM2["Isolated Context Window B (discarded or archived)"]

    MEM1 -->|"600-token structured summary"| PARENT
    MEM2 -->|"500-token UI bug report"| PARENT

    PARENT -->|"Brief 3 (depth=1)"| SUB3["Subagent: Code Editor (Frontier Model) | Tools: read, edit, grep, sandboxed shell"]
    SUB3 -->|"Concise diff & test summary"| PARENT

    PARENT -->|"Final synthesized answer"| USER
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Why a Single Agent Context Gets Polluted

Starting from a 12,000-token baseline (system prompt, schemas, `AGENTS.md`, user request), inspecting three folders inline shows why exploration dominates token budgets:

| Phase | Raw Tool Calls | Tokens Added | Useful Signal Retained |
| :--- | :--- | :---: | :---: |
| Explore `billing/` | 8 `grep`s, 7 `read_file`s (4 dead ends) | +32,000 | ~400 tokens (2 paths + root cause) |
| Explore `auth/` | 6 `grep`s, 5 `read_file`s (clean) | +24,000 | ~80 tokens ("Redis lock OK") |
| Explore `webhooks/` | 9 `grep`s, 6 `read_file`s, 1 test log | +38,000 | ~350 tokens (missing idempotency key) |
| **Single Agent Total** | **42 tool calls** | **+94,000 tokens** | **~830 tokens (0.9% signal!)** |

In a single loop, the parent now carries a **106,000-token boulder** into 20 editing turns and risks compaction erasing turn-1 constraints. With three read-only subagents absorbing 32k, 24k, and 38k on a fast model and returning ~300-token reports each, the parent grows from **12,000 → ~13,500 tokens** (**98.5% less parent bloat**).

### 4.2 Parent-Child Delegation: Briefs, Isolation & Return Contracts

By default, a subagent starts with a **blank slate** (only its profile system prompt + the parent's brief), never seeing the parent's prior turns unless the harness explicitly supports **context forking** (which is expensive and defeats clean-slate isolation). Teach the parent to include **five parts in every brief**: (1) **Objective**, (2) **Context & starting pointers**, (3) **Scope boundaries** (in/out of scope), (4) **Verification / done condition**, and (5) **Output contract**.

```json
{
  "tool": "invoke_subagent",
  "arguments": {
    "profile": "researcher",
    "role": "Webhook Idempotency Auditor",
    "model": "fast",
    "prompt": "Investigate `services/webhooks/` for duplicate-delivery race conditions.\nContext: Stripe retries `checkout.session.completed` within 500ms causing double-charges.\nTasks: (1) Trace route to DB write; (2) Check unique DB constraint or Redis SETNX; (3) Do NOT edit files.\nReturn: exact path:line ranges, race window location, and existing retry tests."
  }
}
```

**Preventing "Lying by Omission" in Return Contracts:** Because the parent never saw the child's files, require **evidence-backed compression**: exact `path:line_start-line_end` citations, verbatim error/symbol quotes, ruled-out leads (so the parent doesn't re-search dead ends), explicit uncertainty/blockers, and offloading huge audits to an artifact file (Ch. 11) with a short summary + path.

### 4.3 Specialized Subagent Profiles

Profiles bundle a focused **system prompt**, deterministic **tool allowlist/denylist**, default **model tier & sandbox**, and **turn/token budget**:

| Profile | Job | Allowed Tools | Blocked Tools | Model Tier | Sandbox |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Researcher (`Explore`)** | Map repos, trace calls, cite lines | `read_file`, `grep`, `glob`, `lsp_references` | `edit_file`, `write_file`, `run_command` | Fast / Cheap (Haiku, Flash, Mini) | Read-only, offline |
| **Code Editor** | Implement a scoped patch | `read_file`, `edit_file`, `write_file`, `grep`, `glob`, `run_command` | `deploy`, `git_push`, destructive MCP | Frontier | Workspace-write, offline |
| **Verifier / Reviewer** | Run tests, audit diffs freshly | `read_file`, `grep`, `git_diff`, `run_command` (tests) | `edit_file`, `write_file` (cannot cheat tests!) | Frontier / Medium | Read-only + test exec |
| **Browser Operator** | Drive web UI, inspect layout/logs | `browser_navigate`, `browser_click`, `browser_screenshot`, `browser_console` | `run_command`, host file tools | Fast Multimodal | Isolated browser |
| **Planner / Architect** | Draft design plan before edits | `read_file`, `grep`, `glob`, `write_plan_artifact` | Code mutation & shell tools | Frontier | Read-only |

Blocking `edit_file`/`write_file` in **Verifier** structurally prevents deleting failing assertions, and its fresh window removes confirmation bias. Teams can declare custom profiles as Markdown + YAML frontmatter (e.g., `.claude/agents/security-reviewer.md`):

```markdown
---
name: security-reviewer
description: Reviews code diffs for injection, auth bypass, and secret leaks.
model: sonnet
tools: [read_file, grep, glob]
disallowedTools: [edit_file, write_file, run_command]
maxTurns: 15
---
You are a read-only security auditor. Inspect only the files listed in the brief.
Cite exact `file:line` and concrete exploit paths. Group findings by severity or state "No issues found."
```

### 4.4 Tool Scoping, Model Tiering & Recursion Depth Limits

1. **Two-Layer Tool Scoping:** Enforce restrictions outside the LLM at **both** the **Schema Layer** (omit disallowed tools from `tools[]`, saving tokens and boosting accuracy, Ch. 03) and the **Execution Layer** (reject unauthorized calls in the dispatcher).
2. **Model Tiering:** Match intelligence to difficulty while capping upgrades via harness policy:

| Subtask Type | Best Tier | Why |
| :--- | :--- | :--- |
| File discovery, `grep` fan-out, log triage | **Fast / Economy** | High call volume, low complexity; 3×–5× faster, 5×–15× cheaper. |
| Browser clicking, form filling, DOM loops | **Fast Multimodal** | Vision-heavy, many tiny UI turns. |
| Race-condition diagnosis, cross-file refactoring | **Frontier** | Subtle logic errors from weak models waste more tokens retrying. |

3. **Recursion Depth, Concurrency & Shared Budgets:** Without hard caps, recursive delegation creates a **subagent fork bomb** (3 → 9 → 27 → 121 concurrent loops burning \$50/min):

```mermaid
flowchart TD
    P["Parent (depth=0)"]
    A["Subagent A (depth=1)"]
    B["Subagent B (depth=1)"]
    A1["Subagent A1 (depth=2)"]
    A2["Subagent A2 (depth=2)"]
    B1["Subagent B1 (depth=2)"]
    B1a["Subagent B1a (depth=3) — BLOCKED!"]

    P -->|"spawns"| A & B
    A -->|"spawns"| A1 & A2
    B -->|"spawns"| B1
    B1 -.->|"tries to spawn"| B1a
```

Enforce **four invariants** in harness code: (1) **`max_depth`** (typically `1` or `2`): strip `invoke_subagent` from child schemas when `depth >= max_depth`; (2) **`max_concurrent_subagents`** semaphore (e.g., 4–20) to prevent 429 storms and RAM spikes; (3) **Tree-wide `BudgetLedger`** capping total dollars/tokens across parent + all descendants; (4) **Cascading cancellation** (`asyncio.Task.cancel()`) down the whole tree on `Ctrl+C` or parent abort.

### 4.5 When to Use a Subagent vs. Working Directly in the Parent

Every spawn pays a cold-start cost (system prompt prefill / cache write, brief tokens, and minor summarization loss):

| Scenario | Best Choice | Why |
| :--- | :--- | :--- |
| Reading 1–3 known files | **Directly in parent** | 1 parallel turn, zero cold-start, lossless context. |
| Broad search across unfamiliar repo | **Read-Only Researcher** | Keeps 30k–80k dead-end tokens out of parent on a fast model. |
| Triaging 5,000 lines of noisy test/build logs | **Verifier / Triage subagent** | Absorbs noise, returns exact failing tests + stack traces. |
| Independent work across 3+ modules | **Parallel subagents** (+ Ch. 27 worktrees if editing) | Cuts wall-clock time via concurrency. |
| Tightly coupled 5-line edit in loaded file | **Directly in parent** | Brief costs more tokens than applying the patch. |
| Adversarial review of parent's own code | **Fresh Verifier subagent** | Eliminates confirmation bias; read-only enforces honesty. |
| Multi-step live browser interaction | **Browser Operator** | Isolates bulky DOM/screenshots and strips shell access. |

---

## 5. How Real Harnesses Do It

- **Claude Code & Anthropic Multi-Agent Research:** Native `Agent`/`Task` tool forks isolated contexts with built-in **Explore** (fast read-only researcher), **Plan**, and **General-Purpose** profiles plus custom `.claude/agents/*.md` files. Enforces `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` and `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`. Anthropic's BrowseComp research confirmed total token budget, parallel calls, and model choice drive most gains.
- **OpenAI Codex CLI & Agents SDK:** Pairs role-based delegation with `read-only` vs. `workspace-write` sandboxes and isolated Git worktrees (Ch. 27) for parallel implementers.
- **Gemini CLI & OpenCode:** Provide declarative role profiles with per-profile model routing and tool allowlists so frontier planners offload sweeps and verification to lighter helpers.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Subagent fork bomb** | Unlimited nesting spawns dozens of concurrent loops hitting 429s and blowing budgets. | Default `max_depth = 1`, strip spawn tool at limit, enforce semaphore + shared `BudgetLedger`. |
| **Lazy/vague brief** | Blank-slate child ("Fix the auth bug") re-discovers everything or edits the wrong file. | Require objective, known pointers, scope limits, done condition, and output contract. |
| **Telephone game** | Vague summary forces parent to re-read all 12 files anyway. | Mandate verbatim `path:line` citations, symbol names, and exact error excerpts. |
| **Cold-start over-delegation** | Spawning a child just to read `package.json` wastes latency and tokens. | Instruct parent to run quick targeted lookups directly; delegate broad/noisy/parallel work. |
| **Prompt-only read-only role** | Prompt injection triggers `run_command` or `edit_file` left in schema. | Enforce allowlists at both schema generation and tool dispatch. |
| **Parallel editor collisions** | Two writers editing the same directory corrupt files and `.git/index.lock`. | Share a working directory only for readers; isolate parallel writers with Ch. 27 worktrees. |

---

## 7. Build It Yourself: Mini-Lab

This Python `SubagentManager` implements clean-slate context isolation, two-layer tool scoping, model tiering, `max_depth` enforcement, an `asyncio.Semaphore` concurrency cap, and a shared `SharedBudgetLedger`.

```python
import asyncio
import uuid
from dataclasses import dataclass
from typing import Any, Awaitable, Callable


@dataclass(frozen=True)
class SubagentProfile:
    name: str
    system_prompt: str
    allowed_tools: frozenset[str]
    model_tier: str = "fast"  # "fast" | "frontier" | "inherit"
    max_turns: int = 15
    can_spawn_children: bool = False


class BudgetExceededError(RuntimeError):
    """Raised when the entire agent tree exceeds its shared token ceiling."""


class SharedBudgetLedger:
    def __init__(self, max_total_tokens: int):
        self.max_total_tokens = max_total_tokens
        self.used_tokens = 0
        self._lock = asyncio.Lock()

    async def record(self, tokens: int) -> None:
        async with self._lock:
            self.used_tokens += tokens
            if self.used_tokens > self.max_total_tokens:
                raise BudgetExceededError(f"Agent tree exceeded budget: {self.used_tokens}/{self.max_total_tokens}")


PROFILES: dict[str, SubagentProfile] = {
    "researcher": SubagentProfile(
        name="researcher",
        system_prompt="Read-only researcher. Cite exact file:line references, never guess symbols, report ruled-out leads.",
        allowed_tools=frozenset({"read_file", "grep", "glob"}),
        model_tier="fast",
        max_turns=12,
    ),
    "verifier": SubagentProfile(
        name="verifier",
        system_prompt="Independent verifier (cannot edit code). Run tests, inspect diffs, return exact pass/fail evidence.",
        allowed_tools=frozenset({"read_file", "grep", "run_tests"}),
        model_tier="frontier",
        max_turns=10,
    ),
    "editor": SubagentProfile(
        name="editor",
        system_prompt="Focused implementer. Complete only the scoped brief, run relevant tests, summarize diffs and results.",
        allowed_tools=frozenset({"read_file", "edit_file", "grep", "glob", "run_tests"}),
        model_tier="frontier",
        max_turns=20,
    ),
}
MODEL_ROUTING = {"fast": "model-fast-mini", "frontier": "model-frontier-pro"}


class SubagentManager:
    def __init__(
        self,
        all_tools: dict[str, Callable[..., Awaitable[str]]],
        llm_call: Callable[[str, list[dict], list[str]], Awaitable[dict[str, Any]]],
        budget: SharedBudgetLedger,
        max_depth: int = 1,
        max_concurrent: int = 4,
    ):
        self.all_tools, self.llm_call, self.budget, self.max_depth = all_tools, llm_call, budget, max_depth
        self.semaphore = asyncio.Semaphore(max_concurrent)

    def _resolve_tools(self, profile: SubagentProfile, depth: int) -> dict[str, Callable]:
        scoped = {name: fn for name, fn in self.all_tools.items() if name in profile.allowed_tools}
        if not profile.can_spawn_children or depth >= self.max_depth:
            scoped.pop("invoke_subagent", None)
        return scoped

    async def spawn(self, profile_name: str, brief: str, parent_model: str, parent_depth: int = 0) -> dict[str, Any]:
        depth = parent_depth + 1
        if depth > self.max_depth:
            return {"status": "error", "error": f"Max subagent depth ({self.max_depth}) reached."}
        profile = PROFILES.get(profile_name)
        if not profile:
            return {"status": "error", "error": f"Unknown subagent profile: {profile_name}"}

        subagent_id = f"sub_{profile_name}_{uuid.uuid4().hex[:8]}"
        model = parent_model if profile.model_tier == "inherit" else MODEL_ROUTING[profile.model_tier]
        scoped_tools = self._resolve_tools(profile, depth)
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": profile.system_prompt},
            {"role": "user", "content": brief},
        ]

        async with self.semaphore:
            for turn in range(1, profile.max_turns + 1):
                response = await self.llm_call(model, messages, list(scoped_tools.keys()))
                await self.budget.record(response.get("usage_tokens", 0))

                if response["stop_reason"] == "end_turn":
                    return {
                        "subagent_id": subagent_id, "profile": profile_name, "model": model,
                        "turns_used": turn, "status": "completed", "summary": response["text"],
                    }

                messages.append({"role": "assistant", "tool_calls": response["tool_calls"]})
                for call in response["tool_calls"]:
                    name = call["name"]
                    if name not in scoped_tools:
                        result = f"ERROR: Tool '{name}' is not permitted for profile '{profile_name}'."
                    else:
                        result = await scoped_tools[name](**call["arguments"])
                    messages.append({"role": "tool", "tool_call_id": call["id"], "content": result})

        return {"subagent_id": subagent_id, "status": "max_turns_reached", "summary": "Turn budget reached."}
```

---

## 8. Key Takeaways & Quick Self-Check

- **Subagents are context-isolation boundaries**, not roleplay personas: noisy exploration stays isolated while evidence-backed summaries keep the parent sharp.
- **Child contexts start blank by default:** Write self-contained briefs (objective, pointers, scope, verification, output contract).
- **Combine tool scoping with model tiering:** Run read-only researchers on fast/cheap models without write tools, and verifiers without edit tools to avoid confirmation bias.
- **Bound delegation deterministically:** Enforce `max_depth`, concurrency semaphores, shared tree-wide budgets, and cascading cancellation in harness code.
- **Avoid over-delegating:** Direct parent tool calls beat cold-start costs on 1–3 known files or tiny local edits.

### Quick Self-Check

**1. Why does running 30 exploratory `grep` and `read_file` calls directly in the parent hurt even if the model has a 1,000,000-token context window?**
<details>
<summary>Show Answer</summary>
Two reasons: <strong>quality</strong> and <strong>cost/latency</strong>. First, irrelevant dead-end search output dilutes model attention ("context rot"), making the model more likely to miss constraints or confuse symbols. Second, because LLMs re-read the entire history on every subsequent turn, carrying 90k tokens of obsolete exploration through 25 editing turns multiplies total token consumption and prefill latency across the whole session.
</details>

**2. You build a `security-reviewer` subagent whose system prompt says *"NEVER edit files or run shell commands."* Is that sufficient to make it read-only? Why or why not?**
<details>
<summary>Show Answer</summary>
No. Prose instructions inside a prompt can be overridden by indirect prompt injection hidden inside untrusted repository files or simply ignored during model confusion. True enforcement requires deterministic harness code that omits <code>edit_file</code>, <code>write_file</code>, and <code>run_command</code> from the subagent's tool schema <em>and</em> rejects them at the tool-execution dispatcher.
</details>

**3. When is it *better* to skip spawning a subagent and do the work directly inside the parent agent?**
<details>
<summary>Show Answer</summary>
When the work is small, targeted, and tightly coupled to the parent's current context, for example, reading 1–3 known files or making a quick edit in code the parent already loaded. Spawning a subagent incurs a cold-start prompt cost, latency overhead, and brief-writing/summarization overhead that outweigh any context savings on tiny tasks.
</details>

**4. Why should a harness remove `invoke_subagent` from a child's tool schema when `depth == max_depth`, rather than merely returning an error if the child calls it?**
<details>
<summary>Show Answer</summary>
Removing the tool from the schema saves prompt tokens, keeps the model focused on direct execution tools, and prevents wasted LLM turns where the child tries to delegate, receives an error, and has to rethink its approach. (Of course, keeping the runtime depth check as a second line of defense is still good practice!)
</details>

---

[← 25. Secret & Credential Isolation](../04-sandboxing-and-security/25-secret-and-credential-isolation.md) | [Table of Contents](../README.md) | [27. Workspace Isolation (Git Worktrees / Ephemeral Clones) →](./27-workspace-isolation-git-worktrees-ephemeral-clones.md)
