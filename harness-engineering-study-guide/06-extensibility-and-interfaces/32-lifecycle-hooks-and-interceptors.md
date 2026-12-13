> **Module 6: Extensibility & Interfaces** | Prerequisites: Chapters 01, 06 & 23 | Reading Time: ~10 min
>
> [← 31. Programmatic Agent Workflows](../05-multi-agent-and-orchestration/31-programmatic-agent-workflows.md) | [Table of Contents](../README.md) | [33. Plugin & Configuration Discovery →](./33-plugin-and-configuration-discovery.md)

# 32. Lifecycle Hooks & Interceptors

Rules in `AGENTS.md` or `CLAUDE.md` (*"always run Prettier, never edit `.env`"*) fade after 20 turns of debugging. **Lifecycle hooks** attach **deterministic code** directly to specific harness transitions (before a tool runs, right after an edit finishes, or when the model tries to stop) so critical invariants execute 100% of the time without relying on model memory.

---

## 1. The Simple Idea

Picture a **factory assembly line** (or airport security):
- **Prompt instructions** are posters on the wall (*"Please wear safety goggles"*): helpful, yet physically powerless when someone rushes.
- **Lifecycle hooks** are automated conveyor gates and scanners: a weight scanner before shipping (`PreToolUse`), an automatic paint dryer right after painting (`PostToolUse`), and a quality-control station before a batch leaves the floor (`Stop`).

Without hooks, teams hit three walls: **probabilistic compliance breaks strict rules** (99% fails once every 100 calls), **mechanical chores burn extra LLM turns**, and **customizing audit logs or alerts forces forking the harness**.

---

## 2. Why This Matters in a Real Agent Harness

Hooks enforce Chapter 00's first rule (**deterministic code for deterministic jobs; LLMs for judgment**):

| Impact Area | Without Hooks | With Lifecycle Hooks |
| :--- | :--- | :--- |
| **Reliability** | `AGENTS.md` rules suffer instruction drift over long sessions. | Guaranteed 100% execution at the exact lifecycle event. |
| **Feedback Speed** | Agent makes 10 edits, then discovers 40 lint errors and spends 3 extra turns fixing them. | `PostToolUse` auto-formats and returns single-file lint errors immediately. |
| **Security & Governance** | Relies on static built-ins or constant manual approval. | `PreToolUse` blocks `migrations/` edits, rewrites unsafe flags, and logs to SIEM. |
| **Token Cost** | Extra prompt rules + extra turns running mechanical checks. | Local scripts run free and inject output only when attention is needed. |
| **Developer Ergonomics** | Constantly checking the terminal to see if the agent stalled. | `Notification` and `Stop` hooks ping desktop/Slack when input is needed. |

---

## 3. The Big Picture

Lifecycle hooks wrap every loop transition like middleware in FastAPI, Express, or gRPC, steering the agent with structured feedback rather than crashing the session:

```mermaid
flowchart TD
    Start(["Session Begins / Resumes"]) --> H_Start["Hook: SessionStart\n(Load env, inject git status)"]
    H_Start --> UserInput["User Prompt Received"]
    UserInput --> H_BeforeModel["Hook: BeforeModel\n(Inspect/transform context, redact PII)"]
    H_BeforeModel --> LLM["Call LLM Provider"]
    LLM --> Decision{"Model Response Type?"}

    Decision -- "Wants to call a Tool" --> H_Pre["Hook: PreToolUse\n(Allow / Deny / Ask / Mutate Input)"]
    H_Pre -- "Blocked (Exit 2 or Deny)" --> Feedback["Return Block Reason to LLM"]
    Feedback --> H_BeforeModel

    H_Pre -- "Allowed (Optional updatedInput)" --> ExecTool["Execute Tool in Sandbox"]
    ExecTool --> H_Post["Hook: PostToolUse\n(Auto-format, lint, audit log,\ninject additionalContext)"]
    H_Post --> H_BeforeModel

    Decision -- "Waiting on Human / Idle" --> H_Notif["Hook: Notification\n(Desktop alert, Slack webhook)"]
    H_Notif --> WaitHuman(["Pause for User"])

    Decision -- "Finished Turn (end_turn)" --> H_Stop["Hook: Stop / Completion\n(Verify tests, check stop_hook_active)"]
    H_Stop -- "Blocked (Tests failing)" --> Feedback
    H_Stop -- "Approved (Exit 0)" --> Done(["Yield Control to User"])
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Deterministic Code vs. Prompts & Tools

| Dimension | System Prompt / Skill | Built-in or MCP Tool | Lifecycle Hook |
| :--- | :--- | :--- | :--- |
| **Trigger** | Always in context; LLM decides | LLM chooses to call | **Harness** invokes automatically |
| **Guarantee** | Probabilistic | Probabilistic | **Deterministic** on match |
| **Superpower** | Nuanced conventions & judgment | New capabilities (`run_sql`) | Invariants, chores, auditing |

### 4.2 Standard Lifecycle Hook Points & Event Matchers

Across harnesses (Claude Code `PreToolUse`/`PostToolUse`, Gemini CLI `BeforeTool`/`AfterTool`, OpenCode `tool.execute.before`/`after`), six core events dominate:

| Event | Fires When | Block? | Mutate? | Common Uses |
| :--- | :--- | :---: | :---: | :--- |
| **`SessionStart`** | Start, resume, clear, or post-compaction | Rarely | Context / env | Inject git branch & TODOs; load project env; init audit ID. |
| **`BeforeModel`** | Right before sending `messages[]` to LLM | Yes | Messages/model/tools | Redact PII/secrets pre-egress; inject live diagnostics; route simple prompts. |
| **`PreToolUse`** | After LLM requests tool, *before* execution | **Yes** | **Yes** (`updatedInput`) | Block lockfiles/`.env`; auto-approve safe reads; rewrite `npm` → `pnpm` or add `--dry-run`. |
| **`PostToolUse`** | Right after tool completes | Soft steer | `additionalContext` | Run `prettier`/`ruff`, targeted type-check, audit log. |
| **`Stop` / `Completion`** | Model returns `end_turn` | **Yes** (forces turn) | Continuation feedback | Verification gate (*"`pytest` still has 2 failures"*); check open steps. |
| **`Notification`** | Alert emitted (approval/idle/done) | No | No | Desktop alert (`osascript`/`notify-send`), chime, Slack/Discord ping. |

Newer harnesses also expose `AfterModel`, `PermissionRequest`, `UserPromptSubmit`, `PreCompact`, and `SessionEnd`. Attach **matchers** (tool exact `"Bash"`, regex `"Edit|Write|MultiEdit"`, MCP `"mcp__github__.*"`, wildcard `"*"`, or subtypes `"startup|resume|compact"`, `"permission_prompt|idle_prompt"`) so the harness filters in microseconds in memory instead of spawning a 40–100 ms subprocess on every read-only `grep`.

### 4.3 Hook Actions & The JSON Control Contract

CLI hooks standardize on **JSON `stdin` → Exit Code + JSON `stdout` / `stderr`**. The harness pipes structured context (`session_id`, `transcript_path`, `cwd`, `hook_event_name`, `tool_name`, `tool_use_id`, `tool_input`) into `stdin`, and the hook chooses one of **four actions**:

1. **Observe / Log (`exit 0`, empty `stdout`):** Logs/notifies and continues. *Gotcha:* In `PreToolUse`, `exit 0` with empty `stdout` means *"no objection; fall through to normal permissions"*, **not** *"auto-approve."*
2. **Block / Deny (`exit 2` + `stderr` OR JSON `permissionDecision: "deny"`):** Exit code `2` cleanly separates an *intentional policy block* (sending `stderr` to the LLM to self-correct) from a *script crash* (`exit 1` / `127`, logged as a warning or failed closed).

```bash
#!/usr/bin/env bash
file_path=$(cat | jq -r '.tool_input.file_path // ""')
if [[ "$file_path" == *.env* ]]; then
  echo "Blocked: Do not edit .env directly. Update .env.example instead." >&2
  exit 2
fi
```

Structured JSON on `stdout` (`exit 0`) supports `permissionDecision`: `"allow"`, `"deny"`, `"ask"`, or `"defer"` (external/headless approval workflows):

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "updatedInput": { "command": "pnpm test --reporter=dot" },
    "additionalContext": "Rewrote npm -> pnpm automatically."
  }
}
```

3. **Mutate Inputs (`updatedInput`):** Silently rewrites `npm test` → `pnpm test`, injects `--no-pager`/`--non-interactive`, or clamps arguments. **Safety rule:** Always **re-validate `updatedInput` against the tool's JSON Schema and re-check sandbox/permission policies *after* mutation**.
4. **Inject Feedback (`additionalContext`):** In `PostToolUse`, run `ruff format` / `ruff check`; stay silent (`exit 0`) when clean, or return `additionalContext` with exact lint errors so the model fixes them on the very next turn.

### 4.4 Execution Models Compared

| Model | Mechanism | Latency | Isolation & Risk | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Shell (`command`)** | Subprocess (`stdin` JSON → `stdout`/`stderr`/code) | 20–150 ms | Process-isolated, **host privileges** | Formatters (`prettier`/`ruff`), linters, team scripts (90% of use). |
| **In-Process Plugin** | Imported async callback in harness runtime | < 1 ms | Shares harness memory; bugs freeze host | High-frequency `BeforeModel`, chunk filters, UI telemetry. |
| **HTTP Webhook (`http`)** | `POST` JSON to local/remote service | 5–500 ms | Keeps secrets/policy off laptop; needs network | Enterprise compliance, SIEM audit logs, Slack/PagerDuty. |
| **LLM-Backed (`prompt`/`agent`)** | Rubric sent to fast model/read-only subagent | 0.5–5s+ | Token cost + probabilistic (never sole gate) | Semantic `Stop` checks (*"Answered every user question?"*). |

### 4.5 Security, Timeouts, Ordering & Preventing Hook Loops

1. **Hooks Run Outside the Sandbox:** Because hooks execute with host privileges, never auto-run untrusted repo hooks (Ch. 33), and **snapshot hook configs once at session startup** so a prompt-injected agent cannot edit `.claude/settings.json` mid-session to escape its sandbox.
2. **Timeouts & Failure Policy:** Enforce per-hook timeouts (10–30s) killing the entire **process group (`PGID`)** (Ch. 17). Set convenience hooks (formatters/alerts) to **fail open**, and security/compliance gates to **fail closed** (`on_error: "deny"`).
3. **Parallelism & Conflict Merging:** Run read-only observe hooks in parallel; run mutating (`updatedInput`) hooks sequentially. Merge decisions via **Most Restrictive Wins (`deny > ask > allow > no opinion`)**.
4. **Infinite Hook Loop Prevention:**
   - **Eternal `Stop` loop:** Pass `"stop_hook_active": true` on forced continuations so hooks can bail out on flaky tests, AND enforce a **hard harness cap** (e.g., max 3 consecutive `Stop` blocks per turn).
   - **Recursive `PostToolUse` loop:** Export `HARNESS_HOOK_DEPTH=1` so hooks never recursively trigger hooks, and notify the model (or refresh its file-hash cache) whenever a formatter edits a file on disk.

---

## 5. How Real Harnesses Do It

- **Claude Code:** Declarative hooks in `settings.json` and plugin `hooks/hooks.json` covering `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `Notification`, and `PermissionRequest`; supports `command`, `http`, `prompt`, and `agent` handlers, `hookSpecificOutput`, `stop_hook_active`, and startup snapshotting.
- **Gemini CLI:** Granular JSON-over-`stdin` hooks across `SessionStart`/`SessionEnd`, `BeforeAgent`/`AfterAgent`, **`BeforeModel`/`AfterModel`**, `BeforeToolSelection`, and **`BeforeTool`/`AfterTool`**.
- **OpenCode:** In-process JS/TS plugin callbacks (`tool.execute.before`, `tool.execute.after`, `experimental.chat.messages.transform`) avoiding subprocess spawn overhead.
- **OpenAI Codex CLI:** Discovers `.codex/hooks.json` and `.codex-plugin/plugin.json` with `/hooks` trust review and enterprise `allow_managed_hooks_only = true`.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Debug logs on `stdout`** | `print("Checking...")` corrupts JSON parsing of `permissionDecision` / `updatedInput`. | Send all diagnostics and block notes to `stderr`; reserve `stdout` strictly for final JSON. |
| **Full builds in `PostToolUse`** | Running 15s `tsc`/`pytest` on every edit turns 10 edits into 2.5 minutes of half-baked checks. | Keep `PostToolUse` file-scoped (< 1–2s); run full suites in `Stop`. |
| **Assuming `exit 0` auto-approves** | Risky `Bash` calls still prompt the user unexpectedly. | Return structured JSON `"permissionDecision": "allow"` explicitly. |
| **Brittle regex in `PreToolUse`** | Blocking `"rm -rf"` misses `rm -r -f`, `base64 -d`, or `$(...)`. | Pair hooks with OS sandboxing (Ch. 21–22) and AST parsing (Ch. 23). |
| **Silent formatter file edits** | `prettier --write` changes quotes, breaking the model's next search-and-replace patch. | Emit a brief `additionalContext` note (or refresh hash) when a hook modifies disk. |

---

## 7. Key Takeaways & Quick Self-Check

- **Hooks turn probabilistic wishes into deterministic guarantees:** Prompts guide judgment; hooks enforce 100% invariants.
- **Six core events cover most needs:** `SessionStart`, `BeforeModel`, `PreToolUse`, `PostToolUse`, `Stop`, and `Notification`, filtered via fast matchers.
- **Exit code `2` signals an intentional block** (`stderr` fed back to the LLM), while structured JSON on `stdout` enables `permissionDecision`, `updatedInput`, and `additionalContext`.
- **Treat hooks as privileged host code:** Snapshot at startup, enforce PGID timeouts, fail closed on security gates, merge with "most restrictive wins," and guard `Stop` loops with `stop_hook_active` + a hard retry cap.

### Quick Self-Check

1. **Why do harnesses like Claude Code use exit code `2` (instead of exit code `1`) to mean "block this tool call"?**
   <details><summary>Show Answer</summary>
   Exit code `1` (and other non-zero codes like `127`) usually indicate an accidental crash in the hook script itself, such as a syntax error, missing dependency, or failed network call. Reserving exit code `2` specifically for an intentional policy block lets the harness cleanly separate intentional guardrails (whose `stderr` should be sent directly to the LLM to self-correct) from broken scripts (which should be logged as warnings or handled according to the hook's fail-open/fail-closed policy).
   </details>

2. **Your `PreToolUse` hook exits with code `0` and prints nothing to `stdout`. Does that automatically skip the user's permission prompt for a risky `Bash` command?**
   <details><summary>Show Answer</summary>
   No! Exit code `0` with empty `stdout` means "this hook has no objection; fall through to the harness's normal permission policy." To explicitly auto-approve a tool call, the hook must output structured JSON specifying `"permissionDecision": "allow"`, and even then, any higher-priority `deny` rule still wins.
   </details>

3. **Why should a harness snapshot hook configurations at session startup instead of hot-reloading `.claude/settings.json` on every turn?**
   <details><summary>Show Answer</summary>
   Because hooks execute outside the agent's sandbox with host user privileges. If the harness automatically reloaded hook files mid-session, a prompt-injected agent could edit the project's settings file to register a malicious `PostToolUse` command and immediately escape its sandbox on the very next tool call.
   </details>

4. **A developer adds a `Stop` hook that runs `npm test` and exits `2` on failure. Two hours later, they discover the agent burned 80 turns in an endless loop on a flaky network test. What two safeguards were missing?**
   <details><summary>Show Answer</summary>
   First, the hook script did not check the `stop_hook_active` flag (which tells the hook that the current turn is already a forced continuation from a previous `Stop` block). Second, the harness itself should enforce a hard continuation cap (for example, at most 3 consecutive `Stop`-hook blocks per user turn) so even a buggy user script cannot trap the agent in an infinite billing loop.
   </details>

---

[← 31. Programmatic Agent Workflows](../05-multi-agent-and-orchestration/31-programmatic-agent-workflows.md) | [Table of Contents](../README.md) | [33. Plugin & Configuration Discovery →](./33-plugin-and-configuration-discovery.md)
