> **Module 5: Multi-Agent & Orchestration** | Prerequisites: Chapters 26–28 | Reading Time: ~14 min
>
> [← 28. Inter-Agent Messaging & Reactive Wakeups](./28-inter-agent-messaging-and-reactive-wakeups.md) | [Table of Contents](../README.md) | [30. Planning Mode & Task Tracking →](./30-planning-mode-and-task-tracking.md)

# 29. Multi-Agent Swarms & Shared Coordination

Chapters 26–28 built the primitives: isolated subagents, Git worktrees, and reactive messaging. Now comes the hardest scaling question: **when you put 3, 5, or 10 agents on one codebase, how do you organize them so they multiply output instead of multiplying chaos?**

---

## 1. The Simple Idea: A Restaurant Kitchen Brigade

One chef cooking for 100 guests avoids conflicts yet hits a speed wall. Six uncoordinated chefs yelling *"Make dinner!"* double-cook the same steak, set one oven to 450°F for pizza and 325°F for soufflé, and stall waiting on each other. Restaurants solved this with the **brigade system**: **clear stations** (ownership boundaries), a **shared ticket rail** (atomic task queue), and an **expeditor + tasting pass** (coordinator + evaluator).

A production **multi-agent swarm** is not a mob of autonomous bots; it is a coordinated team linked by explicit roles, disjoint ownership, shared task state, and structured communication.

---

## 2. Why This Matters in a Real Agent Harness

Single coding agents hit three limits on large tasks: (1) **wall-clock latency** from serial execution, (2) **context pollution** juggling frontend CSS, schemas, auth, and Playwright logs in one thread, and (3) **self-evaluation sunk-cost bias**, where the author convinces itself its own buggy output is "good enough." Swarms attack all three, yet carry a **steep coordination tax** (duplicate prompts, overlapping reads, chatter), so harness engineers must know *how* to coordinate swarms and *when* a single agent wins.

---

## 3. The Big Picture

A production swarm separates the **Shared Task Queue** (source of truth), **Message Board / Mailboxes** (async coordination), **Ownership Boundaries + Worktrees**, and a **Watchdog Monitor**:

```mermaid
flowchart TD
    User["User Goal / Specification"] --> Coord["Coordinator / Team Lead"]
    Coord -->|"Decomposes into DAG tasks"| Queue["Shared Task Queue (File-Locked / CAS)"]
    Coord -->|"Assigns file ownership & briefs"| Board["Shared Message Board / Mailboxes"]

    Queue -->|"Atomic claim (Task 1)"| W1["Worker 1 (Frontend Worktree)"]
    Queue -->|"Atomic claim (Task 2)"| W2["Worker 2 (Backend Worktree)"]
    Queue -->|"Blocked until 1 & 2 done"| Eval["Evaluator Agent (Fresh Context + Tests/Browser)"]

    W1 <-->|"Direct messages & contract updates"| Board
    W2 <-->|"Direct messages & contract updates"| Board
    Eval -->|"PASS or structured bug report"| Board

    Monitor["Watchdog / Stall Monitor"] -.->|"Checks heartbeats & leases"| Queue
    Monitor -.->|"Nudges or re-queues stalled work"| Coord

    W1 -->|"Branch ready"| Merge["Integration & Merge Gate"]
    W2 -->|"Branch ready"| Merge
    Eval -->|"Approved"| Merge
    Merge --> Done["Verified Result to User"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Swarm Topologies

Almost every coding swarm uses one (or a hybrid) of **four topologies**:

1. **Coordinator–Worker (Hub-and-Spoke):** Lead decomposes and dispatches parallel workers, then synthesizes. Great for breadth-first research or sharded refactors; coordinator bottlenecks if workers need frequent cross-talk.

```mermaid
flowchart TD
    Coord["Coordinator"]
    WA["Worker A"]
    WB["Worker B"]
    WC["Worker C"]
    Coord --> WA & WB & WC
```

2. **Pipeline / Assembly Line:** Sequential specialist stages seeded with fresh contexts and structured artifacts. Clean handoffs; late upstream errors require looping back.

```mermaid
flowchart LR
    R["Researcher"] -->|"spec.md"| A["Architect"] -->|"plan.md"| B["Builder"] -->|"diff"| V["Verifier"]
```

3. **Shared Message Board (Peer-to-Peer / Blackboard):** Peers read a shared board/task queue and message directly (e.g., backend notifying frontend of a field rename). Great for cross-layer features and competing-hypothesis debugging; highest chatter/overlap risk if ownership is fuzzy.

```mermaid
flowchart TD
    Board["Shared Board & Task Queue"]
    FE["Frontend"]
    BE["Backend"]
    QA["QA / Docs"]

    Board <--> FE & BE & QA
    FE <--> BE
    BE <--> QA
```

4. **Generator–Evaluator (GAN-Inspired Adversarial Loop):** A fresh-context **Evaluator** grades the **Generator**'s work against an acceptance contract using real tests or a browser. Defeats self-evaluation bias; needs a crisp rubric to prevent endless nitpicking.

```mermaid
flowchart LR
    Planner["Planner"] -->|"acceptance_contract.json"| Gen["Generator"]
    Gen -->|"code + handoff"| Eval["Evaluator"]
    Eval -->|"FAIL: concrete bug list"| Gen
    Eval -->|"PASS"| Done(["Done"])
```

| Topology | Parallelism | Overhead | Best Use Case | Primary Failure Mode |
| :--- | :--- | :--- | :--- | :--- |
| **Coordinator–Worker** | High | Low–Med | Breadth-first research, independent shards | Coordinator context overload during synthesis |
| **Pipeline** | Low | Low | Staged delivery (`spec → code → test`) | Late discovery of upstream design bugs |
| **Shared Message Board** | High | High | Cross-layer features, hypothesis debugging | Chatter, overlapping edits, unclear ownership |
| **Generator–Evaluator** | Low–Med | Medium | High-assurance coding, UI verification | Endless nitpicking if exit criteria are vague |

### 4.2 Ownership Boundaries (File & Module Sharding)

Two workers editing `src/api/users.ts` in separate worktrees only postpone semantic conflicts to merge time. Prevent collisions with **sharding**:
1. **Lock shared interface contracts *before* fan-out** (`src/types/checkout.ts` or OpenAPI); contract updates go through the coordinator or an explicit handshake.
2. **Assign disjoint file globs:** `worker-ui` owns `web/src/checkout/**`; `worker-api` owns `server/src/checkout/**`; shared files (`package.json`, `schema.prisma`, `src/types/**`) belong strictly to the coordinator or integration step.
3. **Enforce write scopes deterministically in the tool router** so rejections double as steering signals:

```python
from fnmatch import fnmatch
from pathlib import PurePosixPath


class OwnershipGuard:
    """Deterministic write-scope enforcer for a swarm worker."""

    def __init__(self, worker_id: str, allowed_write_globs: list[str]) -> None:
        self.worker_id = worker_id
        self.allowed_write_globs = allowed_write_globs

    def check_write(self, relative_path: str) -> tuple[bool, str]:
        normalized = PurePosixPath(relative_path).as_posix().lstrip("./")
        if ".." in PurePosixPath(normalized).parts:
            return False, f"Path traversal blocked for '{relative_path}'."
        if any(fnmatch(normalized, pat) for pat in self.allowed_write_globs):
            return True, "ok"
        return (
            False,
            f"Ownership violation: '{self.worker_id}' cannot modify '{normalized}' "
            f"(allowed: {self.allowed_write_globs}). Message the coordinator for shared contract edits.",
        )
```

### 4.3 Shared State, Task Queues & Claim/Lock Semantics

Chat histories compact and fragment; keep task state in a disk-backed **Shared Task Queue** (JSON/JSONL or SQLite) with three guarantees:
1. **Dependency-Aware DAG (`blocked_by`):** No circular loops; once `T1` (shared types) completes, `T2` (API) and `T3` (UI) unlock concurrently, then `T4` (E2E Playwright) unlocks after both finish.
2. **Atomic Claims (No TOCTOU Double-Booking):** Acquire an OS file lock (`fcntl.flock`), SQLite `BEGIN IMMEDIATE`, or optimistic **Compare-And-Swap (CAS)** (`UPDATE tasks SET status='in_progress', owner=? WHERE id=? AND status='pending' AND version=?`).
3. **Time-Bounded Leases & Heartbeats:** Every claim carries `lease_expires_at` renewed by the harness while active; if a worker crashes or OOMs, expiry lets the watchdog reclaim the task to `pending` (incrementing `attempt` up to `max_attempts`).

```json
{
  "id": "task-02",
  "title": "Implement POST /api/checkout endpoint",
  "status": "in_progress",
  "owner": "worker-backend",
  "owned_globs": ["server/src/checkout/**", "server/tests/checkout/**"],
  "blocked_by": ["task-01"],
  "lease_expires_at": "2026-11-25T19:45:00Z",
  "attempt": 1,
  "max_attempts": 3,
  "acceptance_criteria": ["Rejects negative quantities with HTTP 400", "pytest server/tests/checkout/ passes"],
  "handoff_artifact": ".swarm/handoffs/task-02.md"
}
```

### 4.4 Stall Detection, Monitoring & Graceful Shutdown

| State | Reality | Harness Action |
| :--- | :--- | :--- |
| **Legitimately Waiting** | Finished work, sleeping at 0 tokens. | Healthy: do nothing. |
| **Busy on Slow Tool** | Running `cargo build` or 2-minute E2E tests. | Keep renewing lease while child process is alive. |
| **Wedged / Thrashing** | 10 consecutive edits failing the same test. | Monitor nudges or escalates to Coordinator to re-scope. |
| **Deadlock / Mutual Wait** | All agents idle while `pending`/`in_progress` tasks remain. | Watchdog wakes *only* the single member who can unstick the queue. |

Use a lightweight **timer-driven watchdog** (deterministic code or a low-frequency monitor) rather than coordinator polling (Ch. 28). For **Graceful Shutdown**, never delete a dirty worktree before landing commits; follow **1. Drain** (stop assigning, send `shutdown_requested`) → **2. Checkpoint/Commit** (atomic finish + handoff note) → **3. Land/Merge** (merge/PR + full test suite) → **4. Teardown** (terminate sessions + delete worktrees).

### 4.5 Economics & Diminishing Returns: When Swarms Win (and Lose)

Two landmark 2025 write-ups defined modern swarm strategy:
- **Anthropic's Multi-Agent Research System:** Opus lead + parallel Sonnet workers beat single-agent Opus by **90.2%** on breadth-first research, at roughly **15× chat tokens** (vs. ~4× for a single agent).
- **Cognition's *"Don't Build Multi-Agents"* (Walden Yan):** Warned against parallel writers on tightly coupled code due to **context fragmentation ("Game of Telephone")** and **implicit conflicting decisions** (naming, error style, state shapes).

Both converged on the **Single-Writer / Parallel-Reader Principle**: parallel readers almost always win; parallel writers win only on naturally shardable work (disjoint services, frontend/backend behind locked contracts, isolated test migrations); tightly coupled refactors belong to one agent. Remember **Amdahl's Law for Agents**: if 30% of a task is sequential (planning, contracts, integration), even infinite workers cap speedup at $1 / 0.30 \approx 3.33\times$ while token cost climbs linearly or worse!

| Task Shape | Best Architecture | Why |
| :--- | :--- | :--- |
| Localized bug or tightly coupled refactor | **Single Agent** | Full shared context; zero implicit-decision clashes; cheapest. |
| Broad search + localized edit | **Single Writer + Read-Only Subagents** | Parallel subagents cut search noise; one writer keeps edits coherent. |
| Long-running app needing polish | **Planner → Generator ↔ Evaluator** | Fresh evaluator eliminates self-grading bias without merge wars. |
| Cleanly shardable multi-module feature/audit | **Full Swarm (Coordinator + Sharded Workers)** | True parallelism across disjoint ownership boundaries. |

> **Rule of thumb:** Earn your complexity. Reach for a multi-writer swarm only when clean non-overlapping file ownership exists and wall-clock savings justify a 3×–15× token multiplier.

---

## 5. How Real Harnesses Do It

- **Claude Code Agent Teams:** Combines a **Team Lead** (optional Delegate Mode), independent **Teammates**, a file-locked Shared Task List (`pending` → `in_progress` → `completed` with dependencies), and peer JSON mailboxes (`~/.claude/teams/{team-name}/inboxes/{agent-name}.json`), inspectable across `tmux`/iTerm2 panes.
- **Anthropic's Planner–Generator–Evaluator & Orchestrator–Worker Research:** Uses GAN-inspired **default-FAIL acceptance contracts** verified via tests/Playwright for long builds, and model tiering + effort-scaling rules (1 agent simple, 2–4 comparison, 10+ massive breadth-first) for research.
- **Cognition (Devin):** Keeps mutations single-threaded with continuous traces and compaction, delegating only read-heavy gathering and clean-context reviews.
- **Shared-Board Swarms (e.g., Antigravity Swarm):** Public message board, `workspace: "share"` Git worktrees for parallel authors vs. `inherit` for readers/verifiers, and a timer-driven monitor role detecting global stalls.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Unsharded parallel writers ("Merge Hell")** | 3 workers edit `app.py`/`utils.py`; merge fixes cost more than writing it once. | Lock contracts upfront, enforce disjoint globs in tool layer, reserve shared files for coordinator. |
| **Self-evaluation bias** | Builder declares broken UI "looks great!" | Use a fresh-context Evaluator with tests/browser and a default-FAIL checklist. |
| **Runaway spawning on trivial tasks** | Renaming one button spawns 5 roles and burns \$4. | Add effort-scaling prompt rules + hard `max_workers` / `max_total_tokens` caps. |
| **Lost work on premature kill** | Deleting a worker's worktree before landing wipes 15 minutes of edits. | Enforce `drain → commit → merge → teardown`; refuse deleting dirty worktrees unforced. |
| **Cyclic or unleased DAG deadlocks** | `A blocked_by B` + `B blocked_by A`, or crashed worker holds permanent lock. | Run cycle detection on every `add_task` and enforce time-bounded leases + watchdog reclamation. |
| **Shared-board chatter storms** | Peers burn 30 turns replying *"Thanks, got it!"* | Post only actionable state changes, contract questions, or blockers; never pure acks. |

---

## 7. Build It Yourself: Mini-Lab

This zero-dependency Python `SwarmTaskQueue` implements `fcntl.flock` atomic locking, crash-safe temp-file persistence, DFS cycle detection, time-bounded leases, and a watchdog reclaiming expired locks or flagging global stalls.

```python
from __future__ import annotations

import fcntl
import json
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Optional


@dataclass
class Task:
    id: str
    title: str
    owned_globs: list[str]
    blocked_by: list[str] = field(default_factory=list)
    status: str = "pending"  # pending | in_progress | completed | failed
    owner: Optional[str] = None
    lease_expires_at: float = 0.0
    attempt: int = 0
    max_attempts: int = 3
    handoff_note: str = ""


class SwarmTaskQueue:
    """Disk-backed, file-locked DAG task queue for parallel agent processes."""

    def __init__(self, state_path: Path, lease_seconds: float = 180.0) -> None:
        self.state_path = state_path
        self.lock_path = state_path.with_suffix(".lock")
        self.lease_seconds = lease_seconds
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        if not self.state_path.exists():
            self.state_path.write_text("{}", encoding="utf-8")

    def _with_lock(self, fn):
        with self.lock_path.open("a+", encoding="utf-8") as lock_file:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
            try:
                raw = json.loads(self.state_path.read_text(encoding="utf-8"))
                tasks = {tid: Task(**data) for tid, data in raw.items()}
                result = fn(tasks)
                tmp = self.state_path.with_suffix(".tmp")
                tmp.write_text(json.dumps({k: asdict(v) for k, v in tasks.items()}, indent=2), encoding="utf-8")
                tmp.replace(self.state_path)
                return result
            finally:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)

    def add_task(self, task: Task) -> None:
        def _op(tasks: dict[str, Task]) -> None:
            tasks[task.id] = task
            if self._has_cycle(tasks):
                del tasks[task.id]
                raise ValueError(f"Dependency cycle detected when adding '{task.id}'.")
        self._with_lock(_op)

    def claim_next(self, worker_id: str) -> Optional[Task]:
        now = time.time()
        def _op(tasks: dict[str, Task]) -> Optional[Task]:
            for task in tasks.values():
                if task.status != "pending":
                    continue
                if all(dep in tasks and tasks[dep].status == "completed" for dep in task.blocked_by):
                    task.status, task.owner = "in_progress", worker_id
                    task.attempt += 1
                    task.lease_expires_at = now + self.lease_seconds
                    return task
            return None
        return self._with_lock(_op)

    def renew_lease(self, task_id: str, worker_id: str) -> bool:
        now = time.time()
        def _op(tasks: dict[str, Task]) -> bool:
            t = tasks.get(task_id)
            if t and t.status == "in_progress" and t.owner == worker_id:
                t.lease_expires_at = now + self.lease_seconds
                return True
            return False
        return self._with_lock(_op)

    def complete_task(self, task_id: str, worker_id: str, handoff_note: str) -> None:
        def _op(tasks: dict[str, Task]) -> None:
            t = tasks[task_id]
            if t.owner != worker_id:
                raise PermissionError(f"{worker_id} does not own {task_id} (owner: {t.owner})")
            t.status, t.lease_expires_at, t.handoff_note = "completed", 0.0, handoff_note
        self._with_lock(_op)

    def watchdog_sweep(self) -> dict[str, list[str]]:
        now = time.time()
        def _op(tasks: dict[str, Task]) -> dict[str, list[str]]:
            requeued, failed = [], []
            for t in tasks.values():
                if t.status == "in_progress" and t.lease_expires_at < now:
                    t.owner = None
                    if t.attempt >= t.max_attempts:
                        t.status = "failed"; failed.append(t.id)
                    else:
                        t.status = "pending"; requeued.append(t.id)
            active = [t.id for t in tasks.values() if t.status == "in_progress"]
            claimable = [
                t.id for t in tasks.values()
                if t.status == "pending" and all(tasks[d].status == "completed" for d in t.blocked_by if d in tasks)
            ]
            remaining = [t.id for t in tasks.values() if t.status in ("pending", "in_progress")]
            stalled = remaining if (remaining and not active and not claimable) else []
            return {"requeued": requeued, "failed": failed, "stalled": stalled}
        return self._with_lock(_op)

    @staticmethod
    def _has_cycle(tasks: dict[str, Task]) -> bool:
        visiting, visited = set(), set()
        def dfs(tid: str) -> bool:
            if tid in visiting:
                return True
            if tid in visited or tid not in tasks:
                return False
            visiting.add(tid)
            if any(dfs(dep) for dep in tasks[tid].blocked_by):
                return True
            visiting.remove(tid); visited.add(tid)
            return False
        return any(dfs(tid) for tid in tasks)


if __name__ == "__main__":
    queue = SwarmTaskQueue(Path("/tmp/demo_swarm/tasks.json"), lease_seconds=0.1)
    queue.add_task(Task("t1", "Define API contract", ["shared/types.ts"]))
    queue.add_task(Task("t2", "Build API route", ["server/**"], blocked_by=["t1"]))
    queue.add_task(Task("t3", "Build UI form", ["web/**"], blocked_by=["t1"]))

    t = queue.claim_next("coord")
    assert t and t.id == "t1"
    queue.complete_task("t1", "coord", "Exported CheckoutPayload in shared/types.ts")
    w1, w2 = queue.claim_next("worker-backend"), queue.claim_next("worker-frontend")
    print("Claimed:", w1.id if w1 else None, w2.id if w2 else None)
    time.sleep(0.15)
    print("Watchdog sweep:", queue.watchdog_sweep())
```

---

## 8. Key Takeaways & Quick Self-Check

- **Choose the simplest topology that fits:** Coordinator–Worker for breadth-first fan-out, Pipeline for staged handoffs, Shared Board for cross-layer work, Generator–Evaluator to kill self-evaluation bias.
- **Shard writes strictly:** Lock shared contracts upfront, assign disjoint file globs, and enforce ownership deterministically in harness code.
- **Externalize shared state:** Use a dependency-aware DAG task queue with atomic claims, time-bounded leases, and disk-backed handoffs.
- **Monitor stalls & shut down gracefully:** Distinguish healthy idle workers from wedged/deadlocked ones, and always drain → commit → merge before tearing down worktrees.
- **Respect swarm economics:** Prefer **single writer + parallel read-only helpers** unless clean write sharding justifies a 3×–15× token multiplier.

### Quick Self-Check

1. **Why does Cognition's *"Don't Build Multi-Agents"* critique warn specifically against parallel *writer* agents on tightly coupled code, even if each worker has its own Git worktree?**
   <details><summary>Show Answer</summary>
   Git worktrees prevent *filesystem* collisions, not *architectural* collisions. Writing code involves dozens of implicit decisions (naming, error handling, helper abstractions, state assumptions). Two parallel writers in isolated contexts make incompatible implicit decisions, creating a "game of telephone" and painful semantic conflicts when their branches are merged. Parallel *readers* (researchers, reviewers) do not suffer from this because a single writer still owns all coherent code mutations.
   </details>

2. **Why should an Evaluator agent in a Generator–Evaluator loop run in a completely fresh context window rather than continuing the Generator's conversation?**
   <details><summary>Show Answer</summary>
   Continuing the Generator's conversation causes **sunk-cost / self-evaluation bias**: seeing all the effort and reasoning that went into the patch makes the model rationalize flaws and gloss over bugs. A fresh-context Evaluator sees only the acceptance contract, the final code/running app, and real tool outputs (tests, Playwright), producing far more objective bug reports.
   </details>

3. **In a shared task queue, why do you need *both* atomic claims (`flock` / CAS) *and* time-bounded leases?**
   <details><summary>Show Answer</summary>
   Atomic claims prevent two live workers from grabbing the same task at the exact same moment (TOCTOU race condition). Time-bounded leases solve the opposite failure: if a worker claims a task and then crashes or hangs, the lease expires so a watchdog can safely return the task to `pending` instead of leaving downstream dependent tasks blocked forever.
   </details>

4. **A user asks your coding harness to rename a single internal helper function across 3 tightly coupled files in one package. Should you spin up a 4-agent swarm?**
   <details><summary>Show Answer</summary>
   No. A single agent with `ripgrep`/LSP and a test runner will finish faster, cheaper, and with zero coordination risk. Spinning up a swarm here violates effort-scaling rules: the setup, duplicate system prompts, and merge overhead would cost several times more tokens and latency than just doing the edit in one linear thread.
   </details>

---

[← 28. Inter-Agent Messaging & Reactive Wakeups](./28-inter-agent-messaging-and-reactive-wakeups.md) | [Table of Contents](../README.md) | [30. Planning Mode & Task Tracking →](./30-planning-mode-and-task-tracking.md)
