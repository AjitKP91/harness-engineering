> **Module 5: Multi-Agent & Orchestration** | Prerequisites: Chapters 10 & 26 | Reading Time: ~12 min
>
> [← 29. Multi-Agent Swarms & Shared Coordination](./29-multi-agent-swarms-and-shared-coordination.md) | [Table of Contents](../README.md) | [31. Programmatic Agent Workflows →](./31-programmatic-agent-workflows.md)

# 30. Planning Mode & Task Tracking

Asking a coding agent to *"migrate session cookies to JWTs with refresh rotation"* without planning often leads to 14 half-edited files, failing tests, and `git reset --hard`. **Planning Mode** (separating *"think & design"* from *"edit & execute"*) and **Live Task Tracking** (a durable structured checklist surviving 50+ turns and compaction) prevent premature commitment and long-horizon drift.

---

## 1. The Simple Idea: Measure Twice, Cut Once (With a Clipboard)

A carpenter remodeling a kitchen uses two tools before picking up a sledgehammer:
1. **Blueprint first (Planning Mode):** Check plumbing and wiring, sketch a plan, and align with the homeowner. Moving a wall on paper costs 30 seconds and an eraser; moving a framed wall costs \$5,000.
2. **Clipboard on the wall (Task Tracking):** Pin a live checklist (`[x]`, `[→]`, `[ ]`). Even after lunch or a shift change (just like **context compaction**, Ch. 10), nobody wonders which steps finished and which remain.

---

## 2. Why This Matters in a Real Agent Harness

Polite prompt advice (*"please plan first"*) fails for two structural reasons:
1. **Autoregressive momentum (LLM Sunk-Cost Bias):** Once a model writes a flawed 100-line file, that file anchors subsequent tokens, causing the model to patch around a broken architecture instead of reverting. A hard read-only planning phase prevents premature commitment.
2. **Long-horizon drift & "Context Anxiety":** Over 40+ turns, early requirements get buried or compacted (Ch. 10), and models nearing context limits rush to finish early and quietly skip steps. An external task state machine keeps remaining work crisp and mechanically verifiable.

---

## 3. The Big Picture

Read-only planning, human approval, execution mode, persistent task tracking, and dynamic re-planning connect into one loop:

```mermaid
flowchart TD
    Req["Complex User Request"] --> ModeCheck{"Complex or high-risk?"}
    ModeCheck -->|"No (trivial 1-2 step edit)"| DirectExec["Direct Execution (Skip Plan Mode)"]
    ModeCheck -->|"Yes"| PlanMode["Enter Plan Mode (Read-Only Tools Only)"]

    PlanMode --> Explore["Read Codebase, Grep, Inspect Tests"]
    Explore --> Artifact["Write Plan Artifact (plan.md)"]
    Artifact --> Gate{"Human Approval Gate"}

    Gate -->|"Changes Requested"| PlanMode
    Gate -->|"Approved"| InitTasks["Convert Plan into Persistent Task State Machine"]

    InitTasks --> ExecLoop["Execution Mode (Full Tools Unlocked)"]
    ExecLoop --> PickTask["Mark Next Step in_progress"]
    PickTask --> DoWork["Edit Code & Run Verification"]
    DoWork --> Surprise{"Reality contradicts plan?"}

    Surprise -->|"Minor local tweak"| UpdateTasks["Dynamically Re-Plan Task List"]
    UpdateTasks --> ExecLoop
    Surprise -->|"Major architectural change"| ReApprove["Pause & Re-Approve Updated Plan"]
    ReApprove --> Gate
    Surprise -->|"No, verification passed"| MarkDone["Mark Step done"]

    MarkDone --> More{"Pending tasks left?"}
    More -->|"Yes"| CompactCheck["Survives Compaction via Task State Re-Injection"]
    CompactCheck --> PickTask
    More -->|"No"| FinalVerify["Final Check & Summary to User"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Separating "Think & Plan" from "Edit & Execute"

| Dimension | Jump Straight to Editing | Separate Plan → Execute |
| :--- | :--- | :--- |
| **Cost of wrong assumption** | High: revert multi-file edits and re-reason | Near-zero: delete two bullets in `plan.md` |
| **Human review effort** | Auditing a 900-line diff across 11 files | Reviewing a 40-line architectural summary |
| **Exploration depth** | Shallow: stops at the first plausible file | Thorough: read-only mode encourages checking callers & tests |
| **Context cleanliness** | Mixed exploration + broken diffs + reverts | Clean handoff into a fresh/compacted implementation window |

Bonus **model-routing win (Ch. 39):** Run the short Planning Phase on a deeper frontier model and execute the crisp plan on a faster, cheaper tier.

### 4.2 Read-Only Planning Phases, Plan Artifacts & Approval Gates

1. **Enforce Read-Only in Harness Code:** Never trust *"please don't edit files yet"* prose. In Plan Mode, allow only `read_file`, `glob`, `ripgrep`, `lsp_references`, `list_files`, read-only `research` subagents, and a scoped `write_plan_artifact` tool; block `edit_file`, workspace `write_file`, mutating MCPs, and mutating shell commands (or allow only strict read-only shell commands like `git status`/`git diff` with zero redirects).
2. **Concrete 60-Second Plan Artifacts:** Replace vague bullets with concrete changes, **Open Decisions / Trade-offs**, and a **Verification Plan**:

```markdown
# Implementation Plan: Migrate Session Auth to JWT + Refresh Rotation
## Goal & Scope
Replace Redis session cookies with 15-min JWTs + rotating HttpOnly refresh tokens in Postgres.
## Proposed Changes
1. `migrations/014_refresh_tokens.sql`: add `refresh_tokens(id, user_id, token_hash, expires_at, revoked_at)`.
2. `src/auth/tokens.ts`, `middleware.ts`: issue access + rotated refresh tokens; reuse revokes token family.
3. `src/routes/auth.ts`: update `POST /login`, `POST /logout`; add `POST /refresh`.
4. `tests/auth_refresh.test.ts`: cover happy path, expiry, rotation, and reuse-attack revocation.
## Open Decisions / Trade-offs
- Proposing RS256 (`AUTH_PRIVATE_KEY`) over HS256 for microservice verification. Confirm preference.
## Verification Plan
- `npm run db:migrate:test` · `npm test -- tests/auth_refresh.test.ts` · `npm run typecheck`
```

3. **Human Approval Gate:** Calling `exit_plan_mode` / `request_plan_approval` pauses execution with three actions: **Approve & Execute** (`planning → executing`, unlocking write tools + seeding tasks), **Revise with Feedback** (stay read-only and update plan), or **Reject / Cancel** (zero files touched).

### 4.3 Live Task Checklists & Todo State Machines Across Compaction

Markdown lists printed in turn #4 get "lost in the middle" (Ch. 09), vanish under compaction (Ch. 10), and cannot drive live UIs. Store tasks in **structured state outside the message array** (synced to disk, e.g., `~/.claude/tasks/{list_id}.jsonl`) and re-inject a compact ~60-token `<active_task_list>` after every compaction (similar to Manus's `todo.md` recitation keeping goals in the hottest attention window):

```mermaid
stateDiagram-v2
    pending --> in_progress
    in_progress --> done
    in_progress --> skipped
    in_progress --> failed
    failed --> pending: re-plan
```

Enforce four invariants: mark active step(s) `in_progress` *before* running tools; never mark `done` if verification failed; respect `blocked_by` prerequisites; and re-inject state on compaction/resume:

```xml
<active_task_list source="disk" persistent="true">
  [done]        1. Add refresh_tokens database migration
  [in_progress] 2. Implement JWT + refresh rotation in src/auth/tokens.ts
  [pending]     3. Wire POST /refresh and POST /logout routes (blocked_by: 2)
  [pending]     4. Write unit & reuse-attack tests and run full suite (blocked_by: 3)
</active_task_list>
```

### 4.4 Dynamic Re-Planning When Reality Contradicts the Plan

| Magnitude | Example | Right Harness Behavior |
| :--- | :--- | :--- |
| **Tactical (Local)** | Extra helper parameter or one more test file needed. | **Self-adjust in place:** insert/split steps *chronologically* where they happen (never tacked at the bottom) and briefly inform the user. |
| **Strategic (Scope / Architecture)** | WebSockets break on cookie removal, new DB migration, or paid library required. | **Pause & Re-Plan:** mark step `blocked`, update plan artifact, and re-enter the approval gate. |

### 4.5 Anti-Patterns: Over-Planning & Stale Checklists

- **Over-Planning Trivial Tasks:** Running Plan Mode + a 5-step checklist to fix a typo wastes 3–5 turns and triggers **approval fatigue** so humans blindly click "Approve" on important plans. Skip Plan Mode and checklists on 1–2 step edits, pure Q&A, and open-ended exploration; target 3–8 milestone steps.
- **Stale & Performative Checklists:** Leaving finished steps `in_progress`, marking all steps `done` before tests pass, or making 25 micro-steps (`Import os`...). Batch checklist updates **in parallel** with the next step's first tool call (Ch. 04), and add a harness `Stop` check (Ch. 32) nudging the model if it tries to end a turn with unfinished `pending`/`in_progress` items.

---

## 5. How Real Harnesses Do It

- **Claude Code:** `Shift+Tab` toggles read-only **Plan Mode**; task tracking evolved from ephemeral in-prompt `TodoWrite` to disk-backed **Task Tools** (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`) under `~/.claude/tasks/` supporting `blockedBy`, a `Ctrl+T` terminal overlay, and cross-session `CLAUDE_CODE_TASK_LIST_ID`.
- **Anthropic Long-Running App Harness:** Uses file-based specification contracts on disk where every acceptance criterion starts `false` (default-FAIL) until verified.
- **Antigravity & Modern IDE Harnesses:** Pair markdown **Implementation Plan** artifacts + interactive `RequestFeedback` ("Proceed") gates with `update_steps` (3–12 steps batched in parallel) and `update_focus`.
- **Manus AI:** Rewrites `todo.md` periodically during 50-step runs so remaining objectives stay at the tail of the context window, defeating "lost in the middle" drift.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Prompt-only Plan Mode** | Model forgets prose rules after 10 reads and calls `edit_file` or `sed -i`. | Enforce hard read-only allowlists in the tool dispatcher while `mode == "plan"`. |
| **Compaction amnesia** | In-chat bullet lists get summarized away on `/compact`. | Store structured task state on disk and auto-re-inject after compaction. |
| **Analysis paralysis** | Reads 60 files and writes a 10-page doc before editing 1 line. | Cap Plan Mode read budgets (or delegate to a fast researcher subagent, Ch. 26) and enforce concise templates. |
| **Checklist-only turns** | Calling `update_steps` in its own turn doubles round-trips and latency. | Batch checklist updates in parallel with the next step's first tool call (Ch. 04). |
| **Silent step abandonment** | Model hits a snag on step 4 and declares victory on steps 1–3. | Run a completion guard on `end_turn` requiring unfinished steps to be completed or explicitly `blocked`/`skipped`. |

---

## 7. Build It Yourself: Mini-Lab

This runnable Python `PlanAndTaskController` enforces a hard read-only Plan Mode gate, approval transition (`PLANNING → EXECUTING`), dependency-checked persistent tasks, chronological dynamic re-planning, a completion guard, and compaction-safe prompt re-injection.

```python
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from enum import Enum
from pathlib import Path
from typing import Optional


class HarnessMode(str, Enum):
    PLANNING = "planning"
    AWAITING_APPROVAL = "awaiting_approval"
    EXECUTING = "executing"


class TaskStatus(str, Enum):
    PENDING = "pending"
    IN_PROGRESS = "in_progress"
    DONE = "done"
    BLOCKED = "blocked"
    SKIPPED = "skipped"
    FAILED = "failed"


READ_ONLY_TOOLS = {"read_file", "ripgrep", "glob", "write_plan_artifact", "submit_plan"}


@dataclass
class TaskItem:
    id: str
    title: str
    status: TaskStatus = TaskStatus.PENDING
    blocked_by: list[str] = field(default_factory=list)
    note: str = ""


class PlanAndTaskController:
    """Enforces read-only planning and compaction-proof disk-backed task state."""

    def __init__(self, state_dir: Path) -> None:
        self.state_dir = state_dir
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.plan_path = self.state_dir / "implementation_plan.md"
        self.tasks_path = self.state_dir / "tasks.json"
        self.mode = HarnessMode.PLANNING
        self.tasks: list[TaskItem] = self._load_tasks()

    def authorize_tool(self, tool_name: str) -> tuple[bool, str]:
        if self.mode == HarnessMode.PLANNING:
            if tool_name in READ_ONLY_TOOLS:
                return True, "ok"
            return False, f"Tool '{tool_name}' blocked in PLAN MODE. Finish plan artifact and call 'submit_plan' first."
        if self.mode == HarnessMode.AWAITING_APPROVAL:
            return False, "Paused at human approval gate; waiting for plan approval."
        return True, "ok"

    def write_plan_artifact(self, markdown_plan: str) -> Path:
        self.plan_path.write_text(markdown_plan, encoding="utf-8")
        return self.plan_path

    def submit_plan(self) -> None:
        if not self.plan_path.exists():
            raise RuntimeError("Cannot submit plan before writing implementation_plan.md.")
        self.mode = HarnessMode.AWAITING_APPROVAL

    def approve_plan(self, initial_steps: list[tuple[str, str, list[str]]]) -> None:
        self.tasks = [TaskItem(id=tid, title=title, blocked_by=deps) for tid, title, deps in initial_steps]
        self._save_tasks()
        self.mode = HarnessMode.EXECUTING

    def request_plan_revision(self) -> None:
        self.mode = HarnessMode.PLANNING

    def update_task(self, task_id: str, new_status: TaskStatus, note: str = "") -> TaskItem:
        task_map = {t.id: t for t in self.tasks}
        task = task_map[task_id]
        if new_status == TaskStatus.IN_PROGRESS:
            unmet = [d for d in task.blocked_by if d in task_map and task_map[d].status != TaskStatus.DONE]
            if unmet:
                raise ValueError(f"Task '{task_id}' is still blocked by: {unmet}")
        task.status = new_status
        if note:
            task.note = note
        self._save_tasks()
        return task

    def insert_replan_step(self, after_task_id: str, new_task: TaskItem) -> None:
        for idx, t in enumerate(self.tasks):
            if t.id == after_task_id:
                self.tasks.insert(idx + 1, new_task)
                self._save_tasks()
                return
        raise KeyError(f"Anchor task '{after_task_id}' not found.")

    def check_completion_guard(self) -> Optional[str]:
        unfinished = [t.id for t in self.tasks if t.status in (TaskStatus.PENDING, TaskStatus.IN_PROGRESS)]
        if unfinished:
            return f"Warning: Unfinished tasks remain: {unfinished}. Complete or mark 'blocked'/'skipped'."
        return None

    def render_for_prompt(self) -> str:
        lines = [f'<task_state mode="{self.mode.value}">']
        for t in self.tasks:
            deps = f" (blocked_by: {','.join(t.blocked_by)})" if t.blocked_by else ""
            note = f" - {t.note}" if t.note else ""
            lines.append(f"  [{t.status.value:11}] {t.id}: {t.title}{deps}{note}")
        lines.append("</task_state>")
        return "\n".join(lines)

    def _save_tasks(self) -> None:
        payload = [{**asdict(t), "status": t.status.value} for t in self.tasks]
        self.tasks_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    def _load_tasks(self) -> list[TaskItem]:
        if not self.tasks_path.exists():
            return []
        return [TaskItem(**{**item, "status": TaskStatus(item["status"])}) for item in json.loads(self.tasks_path.read_text(encoding="utf-8"))]


if __name__ == "__main__":
    ctrl = PlanAndTaskController(Path("/tmp/demo_plan_session"))
    print("Edit during plan:", ctrl.authorize_tool("edit_file"))
    ctrl.write_plan_artifact("# Plan: Add JWT Refresh Rotation\n1. Schema\n2. Service\n3. Tests\n")
    ctrl.submit_plan()
    ctrl.approve_plan([
        ("t1", "Add refresh_tokens migration", []),
        ("t2", "Implement token rotation service", ["t1"]),
        ("t3", "Add unit & reuse-attack tests", ["t2"]),
    ])
    ctrl.update_task("t1", TaskStatus.IN_PROGRESS)
    ctrl.update_task("t1", TaskStatus.DONE, note="Migration 014 applied")
    ctrl.insert_replan_step("t2", TaskItem("t2b", "Update WebSocket cookie handshake", blocked_by=["t2"]))
    ctrl.update_task("t2", TaskStatus.IN_PROGRESS)

    reloaded = PlanAndTaskController(Path("/tmp/demo_plan_session"))
    reloaded.mode = HarnessMode.EXECUTING
    print("\nRe-injected after compaction:\n" + reloaded.render_for_prompt())
    print("\nCompletion guard:", reloaded.check_completion_guard())
```

---

## 8. Key Takeaways & Quick Self-Check

- **Separate thinking from cutting:** Read-only Planning Mode defeats sunk-cost bias, slashes assumption-fix cost, and gives humans a 1-page design to review before edits.
- **Enforce Plan Mode in code:** Deterministically gate write tools and mutating shell commands while planning.
- **Externalize task checklists:** Persist structured task state outside chat history and auto-re-inject after compaction.
- **Re-plan cleanly:** Adjust tactical steps in chronological order; pause for re-approval on strategic architecture changes.
- **Skip planning theater:** Omit Plan Mode and checklists on trivial 1–2 step tasks, batch updates in parallel, and guard `end_turn` against abandoned steps.

### Quick Self-Check

1. **Why is enforcing Plan Mode with a deterministic tool allowlist so much more reliable than telling the model *"Do not edit any files until I approve"* in the system prompt?**
   <details><summary>Show Answer</summary>
   System prompts are soft probabilistic guidance, after 10 tool calls of reading code, models frequently slip into helpfulness mode and call `edit_file` or a mutating shell command anyway. Enforcing a read-only allowlist in the harness's tool dispatcher makes accidental premature edits mechanically impossible and immediately steers the model back to finishing its plan.
   </details>

2. **Why did harnesses like Claude Code evolve from ephemeral in-prompt checklists (`TodoWrite`) to disk-backed persistent task stores (`TaskCreate`/`TaskUpdate`)?**
   <details><summary>Show Answer</summary>
   Ephemeral checklists trapped inside chat history get pushed into the "lost in the middle" region over long runs, can be summarized away during context compaction, and vanish if the user clears or restarts a session. Disk-backed task stores survive compaction, support explicit `blocked_by` dependencies, power live UI dashboards, and even allow multi-session or multi-agent resumption.
   </details>

3. **Midway through executing an approved plan, the agent discovers that a third-party library it planned to use is deprecated and switching alternatives requires changing the database schema. Should it silently adapt or pause?**
   <details><summary>Show Answer</summary>
   Pause and re-approve! That is a **strategic** change (altering architecture and persistent schema), not a minor tactical tweak. The agent should mark the current task `blocked`, update the implementation plan artifact with the discovery and proposed alternative, and route back through the human approval gate before mutating the schema.
   </details>

4. **What is "approval fatigue," and how does over-planning cause it?**
   <details><summary>Show Answer</summary>
   Approval fatigue happens when a harness interrupts the user with formal plans and approval gates for trivial 1–2 step tasks (like fixing a typo or renaming a local variable). Humans get annoyed and start clicking "Approve" without reading, which defeats the entire safety and alignment purpose of Plan Mode when a genuinely high-risk architectural change arrives later.
   </details>

---

[← 29. Multi-Agent Swarms & Shared Coordination](./29-multi-agent-swarms-and-shared-coordination.md) | [Table of Contents](../README.md) | [31. Programmatic Agent Workflows →](./31-programmatic-agent-workflows.md)
