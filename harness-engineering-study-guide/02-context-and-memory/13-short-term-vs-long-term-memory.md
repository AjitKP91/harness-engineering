> **Module 2: Context & Memory** | Prerequisites: Chapters 09–12 | Reading Time: ~10 min
>
> [← 12. Progressive Disclosure & On-Demand Skills](./12-progressive-disclosure-and-on-demand-skills.md) | [Table of Contents](../README.md) | [14. File Reading, Patching & Diff Application →](../03-tools-and-workspace-interaction/14-file-reading-patching-and-diff-application.md)

# 13. Short-Term vs. Long-Term Memory

Without long-term memory, a fresh terminal session forgets every preference and repo quirk you taught the agent yesterday (`pnpm`, Postgres on port `5433`, terse diffs). Yet naive memory can be *worse* than none: trusting a two-month-old note saying *"Auth uses cookie sessions in `auth.js`"* after the team migrated to JWTs in `src/auth/jwt.ts` actively derails the agent. This chapter covers memory types, file vs. vector storage, reconciliation hygiene, privacy/scoping, and freshness verification.

---

## 1. The Simple Idea: The Plumber's Field Notebook

Imagine a brilliant plumber with midnight amnesia who forgets your shutoff valve location every morning (**short-term working memory only**). Now give them a **field notebook**:
- **Workbench sticky note (Working Memory):** Pipe measurements for *today's* repair; discarded when done.
- **Dated job log (Episodic Memory):** *"March 14: brass fitting leaked; switched to braided steel."*
- **House fact sheet (Semantic Memory):** *"Main shutoff behind laundry dryer; copper pipes; street parking only."*

The rule separating a great plumber from a reckless one: check the notebook, **but always trust the live pipes on the wall over ink in the notebook**, and update the note when the house changes.

---

## 2. Why This Matters in a Real Agent Harness

- **Ends "Groundhog Day" corrections:** Persist user preferences (*"Never mock DB in integration tests"*) once instead of repeating them every session.
- **Captures tribal knowledge invisible in code:** *"Staging freezes Fridays at 2 PM"*, *"CI runs on Linux ARM64"*, *"Legacy billing lives in another repo."*
- **Cuts startup exploration cost:** Injecting 4–6 crisp facts (~200 tokens) avoids spending 8 turns and 30k tokens rediscovering local test setup.
- **Builds developer trust:** Transparent, cleanly scoped, inspectable memory feels like a reliable teammate.

---

## 3. The Big Picture

Separate **short-term working memory** (the active context window) from **long-term persistent stores**, with strict gates on both writes (secret scrubbing + reconciliation) and reads (verify against live code):

```mermaid
flowchart TD
    User["User Request in New Session"] --> Retrieve

    subgraph LTM["Long-Term Memory Stores (Disk / DB - Survives Across Sessions)"]
        Global["Global User Memory (Cross-project preferences)"]
        Project["Project-Local Memory (Repo quirks, past debugging)"]
        Team["Checked-In Repo Rules (AGENTS.md / CLAUDE.md)"]
        Episodic["Episodic Archive (Past session summaries & traces)"]
    end

    LTM --> Retrieve["Session-Start & On-Demand Retrieval (Budget-capped)"]
    Retrieve --> Working

    subgraph Working["Short-Term Working Memory (Active Context Window)"]
        Sys["System Prompt + Static Rules"]
        MemInject["Retrieved Memory Hints (Verify against live code!)"]
        Turns["Active Conversation & Tool Outputs"]
    end

    Working --> Verify["Agent Verifies Hints Against Live Files & Runs Tools"]
    Verify --> TurnDone["Session Progresses / Completes"]

    TurnDone --> Extract["Memory Extraction (Explicit /remember or Background Pass)"]
    Extract --> Scrub["Privacy & Secret Scrubber Gate"]
    Scrub --> Reconcile["Deduplication & Contradiction Check (ADD / UPDATE / DELETE / NOOP)"]
    Reconcile --> LTM
```

---

## 4. Deep Dive

### 4.1 The 4 Memory Types (CoALA Framework)

| Memory Type | Core Question | Coding-Agent Example | Storage | Lifespan |
| :--- | :--- | :--- | :--- | :--- |
| **Working Memory** | *"What am I holding right now?"* | Active turns, file slices, stack trace, active checklist | Context window (RAM) | Single session (Ch. 10) |
| **Episodic Memory** | *"What happened in past sessions?"* | *"Oct 12: Redis streams hit OOM at 10k msg/s; reverted to Postgres LISTEN/NOTIFY."* | Dated session summaries / transcripts | Weeks–months |
| **Semantic Memory** | *"What durable facts & preferences are true?"* | *"Terse replies; `pytest`; run `make db-up` before tests."* | `MEMORY.md` / structured notes / fact DB | Months–permanent (until superseded) |
| **Procedural Memory** | *"How do I run a recurring workflow?"* | Zero-downtime DB migration guide + linter script | `SKILL.md` folders (Ch. 12) | Versioned & reusable |

Keep episodic and semantic stores distinct: episodic entries explain past *why* and age fast, whereas semantic facts should be cleanly **overwritten** when preferences change (`Jest` → `Vitest`).

---

### 4.2 File-Based (`MEMORY.md`) vs. Vector / Graph Database Memory

- **File-Based (`MEMORY.md` + Topic Files):** Store plain Markdown files under `~/.my-agent/projects/<repo-id>/memory/` (`MEMORY.md` capped at ~200 lines / 25 KB pointing to `user_preferences.md`, `build_and_testing.md`, `debugging_lessons.md`). Inject only `MEMORY.md` at startup; the agent reads topic files on demand via `read_file` (progressive disclosure, Ch. 12).
- **Vector / Graph DB (Mem0, Zep, `sqlite-vec`, Qdrant, pgvector):** Embeds facts into numeric vectors (often combined with BM25 keyword search or entity-relationship graphs like `User -> prefers -> Vitest`) and retrieves top-$k$ matches by semantic similarity across thousands of notes and repos.

| Dimension | File-Based (`MEMORY.md` + Notes) | Vector / Graph DB (Mem0, `sqlite-vec`) |
| :--- | :--- | :--- |
| **Setup & Infra** | Zero (plain disk files) | Medium–High (embeddings + vector DB) |
| **Inspectability** | **Excellent:** open and edit in any editor | **Low:** needs CLI/UI query tool |
| **Scalability & Cross-Repo** | Great up to ~50–200 notes; single-repo | Scales to 10,000+ notes across multiple repos |
| **Prompt Cache Impact** | **Cache-friendly** (stable startup index) | **Risky if re-queried into top prefix every turn** (append recalls at tail!) |
| **Best Fit** | 90% of local single-repo coding agents (**start here**) | Multi-repo org / long-lived enterprise assistants |

---

### 4.3 Extraction, Reconciliation (`ADD`/`UPDATE`/`DELETE`/`NOOP`) & Staleness

Keeping memory accurate over months requires three write-and-read hygiene layers:
1. **Explicit vs. Implicit Extraction:** Always honor explicit `/remember` commands immediately. For background auto-extraction at turn/session end, explicitly instruct the extractor to capture durable corrections/environment quirks while **ignoring ephemeral task details** (*"PR #412"*, *"typo on line 88"*).
2. **4-Action Reconciliation (never blind append):** Before saving a candidate fact, retrieve the top 3–5 similar existing memories and choose **`ADD`** (new durable fact), **`UPDATE`** (refine or supersede contradiction, e.g. `pnpm` → `bun`), **`DELETE`** (revoked/false), or **`NOOP`** (already recorded).
3. **Provenance & File-Hash Staleness:** Attach `created_at`, `updated_at`, `evidence_paths` (e.g., `["docker-compose.yml", "Makefile"]`), and `evidence_hash` to stored memories. At startup, hash referenced files in ~1 ms; if changed, tag the memory **`[STALE - verify against docker-compose.yml]`** instead of presenting it as fresh truth.

---

### 4.4 Four Memory Scopes, Privacy & Inspectability

| Scope | What Belongs Here | Example Location | Team-Shared? |
| :--- | :--- | :--- | :---: |
| **1. Session** | Active hypotheses, scratchpad, checklist | In-memory / `.session/<id>/` | No |
| **2. Project-Local** | Personal repo notes, local DB ports, machine quirks | `~/.agent/projects/<repo-id>/memory/` | No |
| **3. Shared Team Repo** | Official standards, architecture, build commands | `./AGENTS.md` / `./CLAUDE.md` (in Git) | **Yes** (human PRs) |
| **4. Global User** | Cross-project style (*"Concise diffs"*, *"Explain regexes"*) | `~/.agent/memory/` | No |

**Three strict trust rules:**
1. **Never auto-write personal memory into Git-tracked `AGENTS.md`:** Machine-maintained memory belongs outside the working tree so `git status` stays clean and private paths never get committed.
2. **Partition projects & scrub secrets before write:** Never let memories from `client-alpha/` leak into personal repos (default to Project-Local scope). Run deterministic secret/PII regex scrubbers (API keys, JWTs, PATs, AWS keys, passwords) and reject extractions from `.env` or `~/.ssh`.
3. **Radical user inspectability:** Provide `/memory` (or plain `.md` files), easy 1-step edit/delete, an opt-out flag (`--no-memory`), and subtle save notices (*"Saved memory: prefer `bun test`"*).

---

### 4.5 What to Persist vs. Live Workspace Ground Truth

**The repository itself is already the most up-to-date memory of the codebase.** Never duplicate volatile code structure or line numbers into long-term memory:

| Category | Persist? | Why |
| :--- | :---: | :--- |
| **User feedback & corrections** (*"Keep diffs minimal; no extra docstrings"*) | **YES** | Cannot be inferred from source code. |
| **Environment & tooling quirks** (*"Use `AWS_PROFILE=staging`; port 5433"*) | **YES** | Eliminates repeated setup trial-and-error. |
| **External / org rules** (*"Never alter `legacy_billing`; Jira PAY"*) | **YES** | Invisible in code alone. |
| **Recurring non-obvious pitfalls** (*"Flush Redis or tests hang"*) | **YES (with evidence path)** | Prevents re-debugging the same trap. |
| **Code structure / line numbers** (*"`UserService` in `user.ts` lines 40–110"*) | **NO (Harmful)** | Goes stale immediately; `grep`/`read_file` give live truth in ms. |
| **Recent git changes / ephemeral debugging state** | **NO** | `git log` already tracks history; clutters future unrelated sessions. |

**Golden Verification Rule:** Always frame recalled memories with: *"Memories come from past sessions and may be outdated. Verify any path, symbol, or flag against live files before acting. Live files and current user instructions always win."*

---

## 5. How Real Harnesses Do It

- **Claude Code:** Separates Git-tracked `CLAUDE.md` from local per-project Auto-Memory (`~/.claude/projects/<project>/memory/`), loads a capped `MEMORY.md` index (~200 lines / 25 KB) pointing to topic files, instructs live-file verification, and exposes `/memory`.
- **Letta / Letta Code (MemGPT lineage):** Treats context like RAM and storage like disk, giving agents self-editing tools across always-in-context **Memory Blocks**, searchable **Recall Memory**, and indexed **Archival Memory** with reflection loops (`/remember`, `/init`).
- **Mem0:** Provides an SDK/MCP semantic + graph memory layer running automated extraction and `ADD`/`UPDATE`/`DELETE`/`NOOP` reconciliation for large cross-repo deployments.
- **Cursor & OpenAI Codex CLI:** Prioritize transparent, human-curated Git rules (`AGENTS.md`, `.cursor/rules/`) plus local settings and resumable session histories for predictability.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Treating recalled memory as infallible ground truth | Timestamp entries and enforce precedence: *Live code > Current user prompt > Stored memory*; never store line numbers. |
| Unbounded `MEMORY.md` bloat ("digital hoarding" to 2,500 lines) | Cap startup index (e.g., 150–200 lines / ~4k tokens), push details to on-demand topic files, and prune periodically. |
| Work repo quirks leaking into personal repos | Default extracted notes to **Project-Local scope** keyed by canonical repo path / git remote hash. |
| Persisting pasted API keys or PII into plaintext memory | Run deterministic secret scrubbers before every write and block extraction from `.env` / `~/.ssh`. |
| Running per-turn vector search and splicing hits into `system` #0 | Keep `MEMORY.md` stable at startup, or deliver per-turn semantic recalls as appended `tool_result` blocks at the tail (Ch. 08). |

---

## 7. Key Takeaways & Quick Self-Check

### Key Takeaways
- **Memory has four distinct jobs:** *Working* (active context RAM), *Episodic* (past session events), *Semantic* (durable facts & preferences), and *Procedural* (`SKILL.md`, Ch. 12).
- **Start with file-based memory (`MEMORY.md` + topic notes):** Zero infrastructure, cache-friendly, and fully human-inspectable; add vector/graph DBs (Mem0, Letta) only when scaling to thousands of cross-repo memories.
- **Write hygiene beats raw storage:** Filter ephemeral task noise, run `ADD`/`UPDATE`/`DELETE`/`NOOP` reconciliation, and track file-hash staleness.
- **Scope and scrub strictly:** Keep machine-maintained project memory outside Git, isolate projects, scrub secrets before writing, and let users inspect/edit/disable anytime.
- **Live code always beats stored memory:** Never store volatile file layouts or line numbers; verify every recalled hint against the live workspace.

### Quick Self-Check

1. **What is the difference between episodic memory and semantic memory, and why shouldn't you lump them into one undifferentiated list?**
   <details>
   <summary>Show Answer</summary>
   <strong>Episodic memory</strong> records time-bound past events (<em>"Oct 12 we tried Redis streams, hit OOM, and reverted"</em>), whereas <strong>semantic memory</strong> holds currently true durable facts (<em>"Use <code>pnpm</code>"</em>). Separating them keeps historical noise out of routine turns and lets superseded semantic facts be cleanly overwritten.
   </details>

2. **Why is saving "The `AuthController` class is in `src/auth.ts` lines 40–110" into long-term memory usually harmful?**
   <details>
   <summary>Show Answer</summary>
   Code changes constantly: the next refactor makes that note stale and misleads the agent into editing the wrong file. Live workspace tools (<code>grep</code>/<code>read_file</code>) provide authoritative code structure in milliseconds; reserve long-term memory for preferences, environment quirks, and external rules not visible in source code.
   </details>

3. **Why is auto-saving user preferences directly into the repository's `AGENTS.md` file a bad idea?**
   <details>
   <summary>Show Answer</summary>
   <code>AGENTS.md</code> is a shared, Git-tracked team file. Auto-writing dirties <code>git status</code>, mixes personal quirks or local machine paths into team conventions, and risks committing private details. Keep auto-memory in a project-local folder outside the repo (<code>~/.agent/projects/&lt;repo-id&gt;/memory/</code>).
   </details>

4. **How does `ADD` / `UPDATE` / `DELETE` / `NOOP` reconciliation protect a memory store over months of daily use?**
   <details>
   <summary>Show Answer</summary>
   Instead of blindly appending duplicates and contradictions (like <em>"use Jest"</em> next to <em>"use Vitest"</em>), reconciliation retrieves similar existing entries first and updates or deletes superseded facts while skipping duplicates (<code>NOOP</code>), keeping memory compact and consistent.
   </details>

---

[← 12. Progressive Disclosure & On-Demand Skills](./12-progressive-disclosure-and-on-demand-skills.md) | [Table of Contents](../README.md) | [14. File Reading, Patching & Diff Application →](../03-tools-and-workspace-interaction/14-file-reading-patching-and-diff-application.md)
