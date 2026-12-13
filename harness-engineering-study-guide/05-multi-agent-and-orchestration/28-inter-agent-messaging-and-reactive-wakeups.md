> **Module 5: Multi-Agent & Orchestration** | Prerequisites: Chapters 18 & 26 | Reading Time: ~12 min
>
> [← 27. Workspace Isolation (Git Worktrees / Ephemeral Clones)](./27-workspace-isolation-git-worktrees-ephemeral-clones.md) | [Table of Contents](../README.md) | [29. Multi-Agent Swarms & Shared Coordination →](./29-multi-agent-swarms-and-shared-coordination.md)

# 28. Inter-Agent Messaging & Reactive Wakeups

Once your harness spawns isolated subagents (Ch. 26) in isolated worktrees (Ch. 27), runtime coordination breaks in three ways if wired naively: **blocking calls** freeze the parent for minutes, **polling loops** (`check_status()` every 10s) burn 400k tokens printing *"Still waiting..."*, and **one-shot RPCs** discard 15 turns of work whenever a subagent hits a login wall or ambiguity. **Asynchronous inter-agent messaging and reactive wakeups** applies the distributed-systems **Actor Model** to fix all three cleanly.

---

## 1. The Simple Idea: Holding on the Phone vs. Office Mailboxes With a Desk Bell

Coordinating three teammates offers three modes:
1. **Staying on hold (Synchronous Blocking):** You stay frozen on the line with Alice and cannot answer Bob's knock or a customer question.
2. **Pacing the hall every 15 seconds (Polling Loop):** Asking *"Done yet?"* wastes everyone's afternoon and burns token budgets.
3. **Office Mailboxes + a Desk Bell (Async Messaging & Reactive Wakeup):** Drop task envelopes into Alice's, Bob's, and Carol's trays, then **nap at zero token cost**. If Carol drops a clarifying question in your tray, your bell rings, you answer in two lines, and sleep again; when Alice and Bob finish together, one ring wakes you to read both memos at once.

Without reactive messaging, harnesses suffer **runaway polling bills**, **frozen unsteerable UIs**, **wasted partial work** on mid-task questions, and **silent hangs or deadlocks**.

---

## 2. Why This Matters in a Real Agent Harness

Event-driven mailboxes generalize Chapter 18's background-process notifications to networks of agents:
- **Zero-Token Idle Waiting:** Sleeping agents make zero API calls until an event arrives.
- **Bidirectional Pause & Resume:** Subagents ask the parent (or human) for decisions or logins and resume in their exact preserved context window.
- **Unified Event Loop:** Subagent messages, background shell completions (Ch. 18), timers, and queued user messages all flow through one mailbox queue.
- **Fault Isolation & Replay:** Serializable message envelopes (never shared mutable memory) log cleanly to disk for debugging and crash recovery (Ch. 37).

---

## 3. The Big Picture

Zero-token sleep, mid-task clarification, coalesced delivery, and full-context resumption in action:

```mermaid
sequenceDiagram
    participant User
    participant Parent as Parent Agent
    participant Bus as Harness Message Bus & Mailboxes
    participant SubA as Subagent A (Researcher)
    participant SubB as Subagent B (Browser)

    User->>Parent: "Audit webhooks and test checkout flow"
    Parent->>Bus: invoke_subagent(SubA, brief_A)
    Parent->>Bus: invoke_subagent(SubB, brief_B)
    Parent->>Bus: end_turn (Parent enters WAITING state - 0 tokens!)

    Bus-->>SubA: Deliver brief_A and wake SubA
    Bus-->>SubB: Deliver brief_B and wake SubB

    SubB->>Bus: send_message(to=Parent, kind=question, "2FA login required")
    SubB->>Bus: end_turn (SubB enters WAITING state - 0 tokens!)

    Bus-->>Parent: Reactive Wakeup (deliver SubB question)
    Parent->>User: "Please sign in to the browser tab and tell me when ready"
    Parent->>Bus: end_turn (WAITING)

    SubA->>Bus: send_message(to=Parent, kind=result, "Webhook audit report")
    Note over Bus: SubA finishes, envelope queued in Parent mailbox

    User->>Parent: "Logged in! Proceed."
    Bus-->>Parent: Reactive Wakeup (coalesced User reply + SubA report!)
    Parent->>Bus: send_message(to=SubB, kind=answer, "User logged in - resume checkout")
    Parent->>Bus: end_turn (WAITING)

    Bus-->>SubB: Reactive Wakeup (resumes with FULL prior context!)
    SubB->>Bus: send_message(to=Parent, kind=result, "Checkout verified OK")
    Bus-->>Parent: Reactive Wakeup (deliver SubB result)
    Parent->>User: "Both audits complete! Here are the results..."
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Synchronous Blocking Calls vs. Asynchronous Event-Driven Messaging

| Dimension | Synchronous Blocking Call | Asynchronous Event-Driven Messaging |
| :--- | :--- | :--- |
| **Execution** | Parent blocks on `run_subagent()` until `tool_result` returns. | `invoke_subagent()` returns `agent_id`; parent works or yields (`end_turn`). |
| **Parallel fan-out** | Only parallel tool calls in one turn (Ch. 04); waits for slowest before reacting. | Reacts to Subagent 1 immediately while Subagent 2 runs, or spawns dynamically. |
| **Mid-task questions** | Awkward (tool call is stuck open). | Natural: child sends `question`, sleeps, gets `answer`, resumes. |
| **User steering** | Parent looks frozen until hard-cancelled. | User messages enter the same mailbox to steer or cancel gracefully. |
| **Complexity** | Simple (~30 lines). | Moderate (mailboxes, actor states, coalescing, watchdogs). |

**Rule of thumb:** Build on async mailboxes underneath; you can always simulate a blocking call on async messaging, never bidirectional steering on rigid blocking calls.

### 4.2 Message Envelopes, Mailboxes, Correlation IDs & Delivery Guarantees

Following the **Actor Model** (Hewitt, Bishop, Steiger 1973; Erlang/OTP, Akka, Orleans), every agent owns a unique address (`agent_id`), private state, a FIFO **mailbox**, and a **single-threaded turn processor** (never mutating history concurrently). Wrap every message in a typed **envelope**:

```json
{
  "message_id": "msg_01J9X4K8M2P7",
  "sender_id": "sub_browser_8a2f",
  "recipient_id": "parent_main_0001",
  "correlation_id": "task_checkout_verify",
  "in_reply_to": "msg_01J9X3Z1A9Q0",
  "kind": "question",
  "priority": "high",
  "created_at": "2026-11-25T19:24:10Z",
  "payload": {
    "text": "Checkout requires selecting a shipping tier: 'Standard ($5)' or 'Express ($18)'. Which one?",
    "artifacts": ["/brain/session-1/browser_sandbox/checkout-step2.png"]
  }
}
```

- `message_id` enables **idempotent deduplication**; `sender_id`/`recipient_id` enforce **routing authorization**; `correlation_id` & `in_reply_to` link OpenTelemetry traces (Ch. 38) and pending subtasks; `kind` (`task_assignment`, `progress`, `question`, `answer`, `result`, `cancel`, `system_notice`) and `priority` let deterministic harness code route and prioritize urgent interrupts.

**Four delivery rules:**
1. **At-Least-Once + Deduplication:** Persist envelopes to SQLite/JSONL before acking `send_message`, tracking seen `message_id`s per recipient.
2. **Per-Sender FIFO:** Guarantees retractions never overtake earlier messages.
3. **Turn-Boundary Injection:** Never mutate `messages[]` mid-stream or mid-`tool_use` (avoiding Ch. 06 `400` alternation errors); drain only at clean turn boundaries.
4. **Wakeup Coalescing (Micro-Batching):** Drain *all* queued envelopes at once (with an optional 50–200 ms debounce for non-urgent completions) so 3 near-simultaneous results wake the parent once instead of 3 times.

### 4.3 Reactive Wakeups: Sleeping at Zero Token Cost

```mermaid
stateDiagram-v2
    state "RUNNING (Active Loop)" as Running
    state "WAITING (0 Tokens)" as Waiting

    Running --> Waiting: stop_reason == end_turn & children/tasks active
    Waiting --> Running: Mailbox receives envelope (subagent msg / task exit / timer / user msg)
```

Yielding (`stop_reason == "end_turn"`) transitions the agent to `WAITING` at **zero token cost** (and virtual-actor runtimes like Orleans/Dapr can even evict sleeping state to disk until woken hours later). One **unified multiplexer** feeds four sources into the same mailbox: (1) inter-agent messages, (2) background shell completions/timeouts (Ch. 18), (3) conditional timers, and (4) queued user messages.

> **Prompt-cache subtlety (Ch. 08):** Provider prompt caches typically expire after ~5 minutes. Coalescing completions and suppressing noisy progress chatter avoids unnecessary wakeups *and* minimizes cache-write churn.

### 4.4 Avoiding Polling Loops, Message Storms & Deadlocks

1. **LLM Polling Anti-Pattern:** Prevent `sleep 10` / `check_status()` loops via prompt guidance (*"stop calling tools to wait"*), conditional timers (`schedule(duration_seconds=180, cancel_on_sender="sub_A")` that auto-cancel when `sub_A` replies), and loop-detector nudges (Ch. 05) after repeated no-op status checks.
2. **Message Storms (Ping-Pong & $O(N^2)$ Broadcasts):** Two polite agents replying *"Thanks!"* / *"You're welcome!"* or 6 peers broadcasting progress ($6 \times 5 = 30$ wakeups/turn) drain budgets fast. Enforce silent-acknowledgment norms (end turn with no `send_message`), per-pair pure-chat circuit breakers (e.g., max 5 exchanges without tool progress), and point-to-point addressing by default.
3. **Deadlocks & the Silent Subagent Hang:** Async mailboxes avoid blocking mutual thread deadlocks, and a clear **DAG hierarchy** (children ask parents; peers escalate to coordinators) prevents logical circular waits. For the **Silent Subagent Hang** (child writes final plain text and forgets to call `send_message(parent)`), build a **harness completion watchdog** that auto-emits a synthetic `subagent_idle` / `subagent_completed` envelope whenever a child goes idle without messaging its parent.

### 4.5 Bidirectional Guidance & Resuming Idle Subagents

Keeping finished or paused subagents alive (`WAITING` at zero cost) enables two high-leverage flows:
1. **Mid-Task Pause & Resume:** A browser subagent hits OAuth/payment checkout, messages the parent `BLOCKED`, and sleeps; once the user signs in, the parent sends a resume envelope and the child finishes in 2 turns inside the **exact same open tab and context**.
2. **Warm Follow-Ups:** Asking a second question about `services/billing/` by messaging the existing idle researcher's `agent_id` leverages its accumulated understanding and warm prompt cache in 1–2 turns instead of re-reading 12 files from scratch.

> **Trust boundary reminder (Ch. 24):** Wrap incoming child replies (especially from browser or untrusted-repo subagents) in untrusted framing (`<agent_message sender="sub_browser_8a2f" untrusted="true">...</agent_message>`) so prompt injection inside a child cannot hijack the parent.

---

## 5. How Real Harnesses Do It

- **Claude Code (`SendMessage`, Background Subagents & Agent Teams):** `SendMessage` targets any active or finished `agentId`, resuming finished subagents with full preserved history; background subagents push completion notices automatically, and Agent Teams extend mailboxes to peer-to-peer teammates.
- **Antigravity & Reactive Subagent Runtimes:** Run `invoke_subagent` asynchronously and route `send_message` by `conversationId` through one reactive wakeup queue multiplexing subagent messages, shell tasks, conditional timers, and user-queued messages.
- **Actor & Durable Frameworks (AutoGen / MS Agent Framework, LangGraph, Temporal / Orleans / Dapr):** Hibernate sleeping actor state and durable human-in-the-loop interrupts to storage so agents survive restarts and multi-day pauses deterministically.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Silent subagent hang** | Child outputs plain text without calling `send_message`, stranding parent in `WAITING`. | Auto-emit synthetic `subagent_idle` / `subagent_completed` envelopes on silent child exit. |
| **Disguised polling loops** | Parent calls `manage_subagents(list)` repeatedly while workers run. | Teach reactive yielding, offer conditional timers, and nudge on consecutive no-op checks. |
| **Polite ping-pong storms** | Peers burn quota on *"Thanks!"* / *"Anytime!"* acknowledgments. | Enforce silent completion on acks, per-pair rate limits, and message-only circuit breakers. |
| **Mid-turn mailbox injection** | Inserting an envelope mid-`tool_use` causes API `400` alternation errors (Ch. 06). | Queue envelopes and drain strictly at clean turn boundaries. |
| **Unbatched rapid wakeups** | 4 subagents finishing within 100 ms trigger 4 separate parent LLM calls. | Drain all queued envelopes together with a 50–200 ms non-urgent coalesce window. |
| **Trusting child text as commands** | Browser subagent relays a webpage's prompt injection verbatim to parent. | Wrap inter-agent messages in untrusted tags and keep security checks in deterministic policy (Ch. 24). |

---

## 7. Build It Yourself: Mini-Lab

This runnable Python `asyncio` blueprint implements an Actor-style `MessageBus` and `ReactiveAgent` with zero-token sleep, `message_id` deduplication, wakeup coalescing, bidirectional mid-task Q&A, and a silent-hang watchdog.

```python
import asyncio
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Awaitable, Callable


@dataclass(frozen=True)
class Envelope:
    sender_id: str
    recipient_id: str
    kind: str  # "task" | "question" | "answer" | "result" | "system_idle"
    payload: str
    correlation_id: str
    message_id: str = field(default_factory=lambda: f"msg_{uuid.uuid4().hex[:8]}")
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())


class AgentMailbox:
    """Per-agent FIFO queue with zero-token reactive wakeup and burst coalescing."""

    def __init__(self, agent_id: str):
        self.agent_id = agent_id
        self._queue: list[Envelope] = []
        self._seen_ids: set[str] = set()
        self._wakeup = asyncio.Event()
        self._closed = False

    def put(self, envelope: Envelope) -> bool:
        if self._closed or envelope.message_id in self._seen_ids:
            return False
        self._seen_ids.add(envelope.message_id)
        self._queue.append(envelope)
        self._wakeup.set()
        return True

    async def wait_and_drain(self, coalesce_ms: int = 100) -> list[Envelope]:
        while not self._queue and not self._closed:
            self._wakeup.clear()
            await self._wakeup.wait()
        if self._closed and not self._queue:
            return []
        if coalesce_ms > 0:
            await asyncio.sleep(coalesce_ms / 1000.0)
        batch, self._queue = self._queue[:], []
        return batch

    def close(self) -> None:
        self._closed = True
        self._wakeup.set()


class MessageBus:
    def __init__(self):
        self._mailboxes: dict[str, AgentMailbox] = {}
        self.transcript: list[Envelope] = []

    def register(self, agent_id: str) -> AgentMailbox:
        mb = AgentMailbox(agent_id)
        self._mailboxes[agent_id] = mb
        return mb

    def send(self, envelope: Envelope) -> None:
        mb = self._mailboxes.get(envelope.recipient_id)
        if not mb:
            raise KeyError(f"Unknown recipient agent: {envelope.recipient_id}")
        self.transcript.append(envelope)
        mb.put(envelope)


class ReactiveAgent:
    def __init__(
        self,
        agent_id: str,
        bus: MessageBus,
        step_fn: Callable[[list[Envelope], Callable[[str, str, str], None]], Awaitable[bool]],
        parent_id: str | None = None,
    ):
        self.agent_id, self.parent_id, self.bus, self.step_fn = agent_id, parent_id, bus, step_fn
        self.mailbox = bus.register(agent_id)
        self.state = "waiting"

    async def run_forever(self) -> None:
        while True:
            self.state = "waiting"
            envelopes = await self.mailbox.wait_and_drain(coalesce_ms=50)
            if not envelopes:
                break

            self.state = "running"
            messaged_parent = False
            corr_id = envelopes[-1].correlation_id

            def send_tool(recipient_id: str, kind: str, payload: str) -> None:
                nonlocal messaged_parent
                if recipient_id == self.parent_id:
                    messaged_parent = True
                self.bus.send(Envelope(self.agent_id, recipient_id, kind, payload, corr_id))

            still_alive = await self.step_fn(envelopes, send_tool)
            if not still_alive and self.parent_id and not messaged_parent:
                self.bus.send(Envelope(
                    self.agent_id, self.parent_id, "system_idle",
                    "[HARNESS NOTICE] Subagent exited without sending a final message.", corr_id,
                ))
            if not still_alive:
                self.state = "completed"
                break


async def demo() -> None:
    bus, done, sub_turns = MessageBus(), asyncio.Event(), 0

    async def parent_step(envelopes: list[Envelope], send) -> bool:
        for env in envelopes:
            print(f"[Parent] woke on {env.kind} from {env.sender_id}: {env.payload}")
            if env.kind == "task":
                send("sub_browser", "task", "Verify checkout flow on staging")
            elif env.kind == "question":
                send(env.sender_id, "answer", "Choose Standard ($5) shipping and continue.")
            elif env.kind in ("result", "system_idle"):
                print(f"[Parent] Done! Total envelopes routed: {len(bus.transcript)}")
                done.set()
                return False
        return True

    async def browser_sub_step(envelopes: list[Envelope], send) -> bool:
        nonlocal sub_turns
        sub_turns += 1
        env = envelopes[-1]
        print(f"[SubBrowser turn={sub_turns}] woke on {env.kind}: {env.payload}")
        if env.kind == "task":
            send("parent", "question", "Found Standard ($5) and Express ($18). Which tier?")
            return True
        if env.kind == "answer":
            send("parent", "result", f"Completed checkout using guidance: '{env.payload}'")
        return False

    parent = ReactiveAgent("parent", bus, parent_step)
    sub = ReactiveAgent("sub_browser", bus, browser_sub_step, parent_id="parent")
    t1, t2 = asyncio.create_task(parent.run_forever()), asyncio.create_task(sub.run_forever())
    bus.send(Envelope("user", "parent", "task", "Test checkout", correlation_id="corr_1"))
    await done.wait()
    parent.mailbox.close(); sub.mailbox.close()
    await asyncio.gather(t1, t2)
```

---

## 8. Key Takeaways & Quick Self-Check

- **Async mailboxes beat blocking and polling:** Unlock parallel reactivity, responsive user steering, and **zero-token sleep**.
- **Model every agent as an Actor:** Unique `agent_id`, private state, FIFO mailbox, single-threaded turn loop, and typed serializable envelopes (`message_id`, `sender_id`, `recipient_id`, `correlation_id`, `kind`).
- **Drain at turn boundaries & coalesce bursts:** Never inject mid-tool-call; micro-batch simultaneous completions into one LLM wakeup.
- **Prevent distributed bugs deterministically:** Use conditional timers + loop nudges against polling, silent-ack norms + rate limits against ping-pong storms, and harness `subagent_idle` watchdogs against silent hangs.
- **Keep idle subagents resumable:** Warm follow-ups and mid-task clarifications reuse existing context and live state at zero idle cost.

### Quick Self-Check

**1. Why is it a bug to append a newly arrived subagent message directly into the parent's `messages[]` array the instant it arrives on the bus?**
<details>
<summary>Show Answer</summary>
The parent might currently be mid-stream or waiting for local <code>tool_result</code> blocks matching an open <code>tool_use</code> turn. Injecting an out-of-band message mid-turn breaks strict LLM message alternation (Chapter 06) and causes API <code>400</code> validation errors. Envelopes must wait in the mailbox and be drained only at a clean turn boundary.
</details>

**2. What is the "Silent Subagent Hang," and how does a harness prevent it deterministically?**
<details>
<summary>Show Answer</summary>
A Silent Subagent Hang happens when a subagent finishes its work, writes its final answer as plain text without calling <code>send_message</code> to its parent, and goes idle, leaving the parent sleeping in <code>WAITING</code> forever. The harness prevents it deterministically by watching every subagent turn exit: if the child becomes idle or exits without having sent an envelope to its parent, the harness automatically injects a synthetic <code>system_idle</code> / <code>subagent_completed</code> envelope into the parent's mailbox.
</details>

**3. Three subagents finish within 120 milliseconds of each other while the parent is asleep. Why should the mailbox coalesce their envelopes instead of waking the parent three separate times?**
<details>
<summary>Show Answer</summary>
Each LLM wakeup re-reads the entire parent context window and adds a full model round-trip of latency. Draining all three envelopes together after a tiny micro-batch window turns three expensive LLM calls into one: cutting token costs, reducing latency, and letting the parent synthesize all three results holistically in a single reasoning step.
</details>

**4. Why is resuming an idle subagent via `send_message(recipient=subagent_id)` often much better than spawning a brand-new subagent for a follow-up question on the same module?**
<details>
<summary>Show Answer</summary>
An idle subagent costs zero tokens while asleep, yet retains its entire accumulated understanding of the files it already read (and any live state like an authenticated browser tab), plus potentially a still-warm prompt cache. Resuming it answers the follow-up in 1–2 turns instead of repeating 10+ cold-start exploration turns.
</details>

---

[← 27. Workspace Isolation (Git Worktrees / Ephemeral Clones)](./27-workspace-isolation-git-worktrees-ephemeral-clones.md) | [Table of Contents](../README.md) | [29. Multi-Agent Swarms & Shared Coordination →](./29-multi-agent-swarms-and-shared-coordination.md)
