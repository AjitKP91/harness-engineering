> **Module 7: Reliability & Evaluation** | Prerequisites: Chapters 06 & 14 | Reading Time: ~13 min
>
> [← 35. Client-Server Protocols (JSON-RPC, ACP, Daemon Architecture)](../06-extensibility-and-interfaces/35-client-server-protocols-json-rpc-acp-daemon-architecture.md) | [Table of Contents](../README.md) | [37. Transcript Logging & Deterministic Replay →](./37-transcript-logging-and-deterministic-replay.md)

# 36. Checkpointing, Snapshots & Rollback

When a human mistypes in an editor, `Cmd+Z` fixes it instantly. When an autonomous agent misfires, it may have modified 14 files, created 3 more, edited `package.json`, and filled 40,000 tokens justifying its broken refactor. **Checkpointing** (automatic, lightweight save points binding workspace disk state to conversation history) turns risky experimentation into a safe time machine.

---

## 1. The Simple Idea

Before a video-game boss fight, you hit **Quick Save**. If the fight goes south, you hit **Load Save**: the world snaps back while you retain what you learned. Without harness checkpointing, three things break:
1. **Dirty-tree panic:** `git reset --hard HEAD` destroys the developer's *own* uncommitted changes alongside the agent's mess.
2. **Zombie memory:** Reverting disk manually leaves 15 turns of the failed attempt in LLM memory, causing broken follow-up patches.
3. **Fear of autonomy:** Developers micromanage every edit instead of delegating multi-file refactors.

---

## 2. Why This Matters in a Real Agent Harness

Checkpointing upgrades trust, speed, and context hygiene:
- **Invisible to Git history:** Never pollutes `git log` or `git status` with 47 `"WIP agent step"` commits.
- **Fast branching exploration:** Try Approach A; rewind 2 turns and try Approach B in seconds.
- **Cleaner context windows:** Rewinding chat with code drops dead-end error logs, preventing context rot (Ch. 09).
- **Crash recovery:** Pairs with turn state machines (Ch. 06) so killed processes never strand half-applied edits.

---

## 3. The Big Picture

Every checkpoint binds a **Conversation Timeline** node to a **Workspace Timeline** snapshot, supporting full or partial rewind:

```mermaid
flowchart LR
    subgraph Turn0["Turn 0 (Start)"]
        M0["Messages: [System, User 1]"]
        FS0["Snapshot: tree_a1b2c3"]
    end

    subgraph Turn1["Turn 1 (Edit auth.ts)"]
        M1["Messages: [... + Edit auth.ts]"]
        FS1["Snapshot: tree_d4e5f6"]
    end

    subgraph Turn2["Turn 2 (Broken Refactor)"]
        M2["Messages: [... + 6 failed edits]"]
        FS2["Snapshot: tree_998877"]
    end

    Turn0 --> Turn1
    Turn1 --> Turn2
    Turn2 -. "Rewind to Turn 1 (Code + Chat)" .-> Turn1
    Turn2 -. "Rewind Code Only (Keep lessons)" .-> FS1
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Why Agent Undo Is Harder Than `Ctrl+Z`

| Dimension | Text Editor (`Ctrl+Z`) | Agent Harness (`/rewind`) |
| :--- | :--- | :--- |
| **Scope** | Single open RAM buffer. | Dozens of files created, edited, renamed, or deleted. |
| **Actors** | Editor only. | Built-in file tools **plus** shell commands (`mv`, `sed`, `npm install`) **plus** concurrent human edits. |
| **Existing user work** | Same edit stack. | Must restore to the pre-turn state, preserving pre-existing unstaged/untracked user edits. |
| **Dual state** | Text only. | Both **disk state** and **LLM message history** (plus tool calls and caches). |
| **External side effects** | None. | API calls, DB migrations, Slack messages, deploys, `git push`. |

**Co-editing race:** If the human edits `README.md` between Turn 1 and Turn 2, rolling back Turn 2 must not clobber `README.md`: capture a fresh pre-turn snapshot right before Turn 2 or track per-file baselines.

### 4.2 Shadow Git Repos, `git write-tree` & Per-Turn File Backups

Three core snapshot strategies trade off completeness and speed:

1. **Per-Turn File Backups (Copy-Before-Write):** Before `write_file`/`edit_file`/`delete_file`, hash and copy the original file into `~/.myagent/file-history/<session>/<sha256>` (or store `{"existed": false}` tombstone for new files). Ultra-fast ($O(\text{edited files})$), zero Git dependency, **but blind to shell edits** (`rm`, `mv`, `sed -i`).
2. **Shadow Git Repository (`GIT_DIR` + `GIT_WORK_TREE`):** Keep a separate `.git` store outside the repo (`~/.myagent/checkpoints/<project-hash>/.git`) pointing `GIT_WORK_TREE` at the workspace, capturing shell edits too without touching the repo's real `.git/`:

```mermaid
flowchart TD
    Shadow["~/.myagent/checkpoints/proj_8f2a/.git\nGIT_DIR (shadow object store + index)"]
    subgraph Tree["/Users/alex/code/my-app/ (GIT_WORK_TREE — user's live workspace)"]
        direction LR
        DotGit[".git/ (Completely untouched · excluded by shadow repo)"]
        Src["src/"]
        Tests["tests/"]
    end
    Shadow -->|"snapshots & restores"| Tree
```

Always exclude `.git/` (and nested `.git` dirs) via `info/exclude` and **strip inherited `GIT_*` env vars** so Dev Container or CI settings never hijack the shadow command into the real repo.

3. **Git Plumbing Snapshots (`git write-tree`):** Stage into a shadow index (`git add -A`), freeze into an immutable zlib-deduplicated Tree object (`git write-tree` → 40-char SHA), preview diffs via `git diff --stat <treeA> <treeB>`, and restore via `git read-tree --reset -u <treeSHA>`. Skips `user.name` errors, GPG signing prompts, and Husky pre-commit hooks.

| Mechanism | Captures Shell Edits? | 50k-File Speed | Touches User `.git`? | Complexity |
| :--- | :---: | :--- | :---: | :--- |
| **Per-turn file backup** | No | Instant ($O(\text{edited})$) | Never | Low |
| **Shadow Git (`commit`)** | Yes | Medium | Never (sanitized env) | Medium |
| **Shadow Git (`write-tree`)** | Yes | Fast (no hooks) | Never (sanitized env) | Medium |
| **CoW FS (APFS/Btrfs)** | Yes (huge binaries) | Instant (OS clone) | Never | High (OS-specific) |

### 4.3 Coupling Conversation Rollback with Filesystem Rollback

Each checkpoint binds both worlds (`checkpoint_id`, `turn_index`, `transcript_offset`, `message_uuid`, `fs_snapshot.tree_sha`, `label`) and supports **three surgical rewind modes**:
1. **Rewind Code + Conversation:** Restore disk to `tree_sha`, truncate active messages cleanly to `message_uuid` (no dangling `tool_use`, Ch. 06), append a non-destructive `rewind` event to the transcript (Ch. 37), and enjoy a warm **prompt-cache hit** (Ch. 08) on the identical earlier prefix!
2. **Rewind Code Only (Keep Lessons):** Restore disk and inject a synthetic notice (`"[System notice: Workspace reverted to chk_002; edits from Turns 3–4 are gone. Re-read files before editing.]"`) to prevent **state split-brain**.
3. **Rewind Conversation Only (Keep Code):** Trim noisy debugging turns (or summarize them) while injecting a concise delta of what changed on disk.

### 4.4 What Cannot Be Rolled Back (and How to Guard It)

Snapshots rewind **local files only**, never external side effects:

<!-- visual:reversible-boundary -->
```mermaid
flowchart LR
    subgraph Rev["Reversible (Local State)"]
        R1["✓ Edited source files"]
        R2["✓ Created / deleted local files"]
        R3["✓ Local build artifacts"]
        R4["✓ Conversation history in RAM"]
    end
    subgraph Irrev["Irreversible (External World)"]
        I1["✗ Sent emails / Slack messages"]
        I2["✗ POST/DELETE to production APIs"]
        I3["✗ git push --force to remote"]
        I4["✗ DROP TABLE / production migrations"]
        I5["✗ terraform apply / cloud deploys"]
        I6["✗ Published npm / PyPI packages"]
    end
```

Guard the boundary with **four layers**: (1) tag tools by `side_effect_level` (`read_only`, `local_reversible` auto-checkpointed, `external_irreversible` never auto-run); (2) require hard approval gates warning *"Cannot be undone by `/rewind`"* (Ch. 23); (3) run dry-runs first (`terraform plan`, `sql EXPLAIN`, `npm publish --dry-run`); (4) attach **idempotency keys** and record returned external IDs to offer **compensating actions** (*"Close Jira PROJ-412?"*) on rollback.

### 4.5 Storage Overhead, Garbage Collection & Binary/Untracked Files

1. **Aggressive Shadow `info/exclude`:** Exclude `.git/`, `**/.git/`, `node_modules/`, `.venv/`, `venv/`, `target/`, `dist/`, `.next/`, `__pycache__/`, `.cache/`, `.env*`, and individual binaries above a size cap (e.g., 10–25 MB) with a warning.
2. **Untracked & Ignored Safety:** Track new non-ignored source files created by the agent, skip ignored dirs/secrets, and on rollback **delete only `current_tree - target_tree` paths**, never `git clean -fdx` (which wipes `.env`, local SQLite DBs, and `node_modules/`).
3. **GC & Retention Caps:** Pin `write-tree` objects via `commit-tree` + `update-ref refs/checkpoints/<session>/<turn>` so `git gc` doesn't prune dangling trees; cap retention (e.g., 100 checkpoints / 30-day TTL) and run background `git gc --auto --prune=now`.

---

## 5. How Real Harnesses Do It

- **Claude Code (`/rewind` & File Checkpointing):** Per-turn file backups (`~/.claude/file-history/<session>/`) for `Edit`/`Write`/`NotebookEdit` (100 recent / ~30 days). `Esc`×2 or `/rewind` offers *Restore code & chat*, *Code only*, *Chat only*, or *Summarize from here* (documented caveat: raw `Bash` edits are not captured).
- **Cline & Roo Code:** Shadow Git repo in VS Code global storage with sanitized `GIT_DIR`/`GIT_WORK_TREE`, excluding build dirs and nested `.git`, showing clickable timeline diffs.
- **Gemini CLI (`/restore`):** Opt-in shadow Git (`~/.gemini/history/<hash>`) paired with JSON conversation checkpoints, rewinding to right before a file tool and re-proposing it.
- **Aider (`/undo`):** Creates clean auto-commits directly on the active branch so `/undo` reverts the last Aider commit safely.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Inherited `GIT_DIR` env vars** | Shadow Git accidentally mutates the user's real staging area in Dev Containers/CI. | Strip all `GIT_*` env vars before setting only shadow `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`. |
| **Running `git clean -fdx`** | Rollback wipes `.env`, SQLite dev DBs, `.vscode/settings.json`, and `node_modules/`. | Delete strictly `current_tree - target_tree` shadow-tracked paths. |
| **No pre-rollback backup** | Accidental rewind to Turn 1 loses 40 minutes of good edits with no redo. | Always snapshot current state right before rolling back ("Undo the Undo"). |
| **Dangling `tool_use` on chat rewind** | Truncating mid-turn causes HTTP 400 on the next LLM call. | Align checkpoints to clean turn boundaries and validate invariants (Ch. 06). |
| **Symlink escape on restore** | Restoring through a symlink writes outside the workspace (`/etc/hosts`). | Never follow escaping symlinks; validate `realpath` inside workspace (Ch. 22). |

---

## 7. Build It Yourself: Mini-Lab

This Python `ShadowGitCheckpointer` uses `git write-tree`, `commit-tree`, `update-ref`, and `read-tree` with sanitized `GIT_*` env vars, automatic pre-rollback redo backups, surgical diff-based deletion preserving `.env`/`node_modules/`, and coupled chat rewind or sync-notice injection.

```python
from __future__ import annotations

import hashlib
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path

DEFAULT_EXCLUDES = [
    ".git/", "**/.git/", "node_modules/", ".venv/", "venv/",
    "__pycache__/", "dist/", "build/", "target/", ".env", ".env.*",
]


@dataclass(frozen=True)
class Checkpoint:
    checkpoint_id: str
    turn_index: int
    tree_sha: str
    message_count: int
    label: str


class ShadowGitCheckpointer:
    """Invisible workspace time-machine backed by a shadow Git repository."""

    def __init__(self, workspace: Path, storage_root: Path) -> None:
        self.workspace = workspace.resolve()
        proj_hash = hashlib.sha256(str(self.workspace).encode()).hexdigest()[:16]
        self.shadow_git_dir = (storage_root / proj_hash / "shadow.git").resolve()
        self.index_file = self.shadow_git_dir / "index"
        self.checkpoints: list[Checkpoint] = []
        self._init_shadow_repo()

    def _git_env(self) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update({
            "GIT_DIR": str(self.shadow_git_dir),
            "GIT_WORK_TREE": str(self.workspace),
            "GIT_INDEX_FILE": str(self.index_file),
            "GIT_TERMINAL_PROMPT": "0",
        })
        return env

    def _run_git(self, *args: str) -> str:
        return subprocess.run(
            ["git", *args], cwd=str(self.workspace), env=self._git_env(),
            capture_output=True, text=True, check=True,
        ).stdout.strip()

    def _init_shadow_repo(self) -> None:
        if not (self.shadow_git_dir / "HEAD").exists():
            self.shadow_git_dir.mkdir(parents=True, exist_ok=True)
            clean_env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
            subprocess.run(["git", "init", "--bare", str(self.shadow_git_dir)], env=clean_env, capture_output=True, check=True)
            self._run_git("config", "core.filemode", "false")
            self._run_git("config", "core.autocrlf", "false")
            exclude = self.shadow_git_dir / "info" / "exclude"
            exclude.parent.mkdir(parents=True, exist_ok=True)
            exclude.write_text("\n".join(DEFAULT_EXCLUDES) + "\n", encoding="utf-8")

    def create_checkpoint(self, turn_index: int, message_count: int, label: str) -> Checkpoint:
        self._run_git("add", "-A")
        tree_sha = self._run_git("write-tree")
        commit_sha = self._run_git("commit-tree", tree_sha, "-m", f"turn-{turn_index}: {label}")
        chk_id = f"chk_{len(self.checkpoints):04d}"
        self._run_git("update-ref", f"refs/checkpoints/{chk_id}", commit_sha)
        chk = Checkpoint(chk_id, turn_index, tree_sha, message_count, label)
        self.checkpoints.append(chk)
        return chk

    def diff_preview(self, from_tree: str, to_tree: str) -> str:
        return self._run_git("diff", "--stat", from_tree, to_tree)

    def _list_tree_files(self, tree_sha: str) -> set[str]:
        out = self._run_git("ls-tree", "-r", "--name-only", tree_sha)
        return set(out.splitlines()) if out else set()

    def rollback(self, target: Checkpoint, messages: list[dict], rewind_chat: bool = True) -> tuple[list[dict], Checkpoint]:
        # 1. Snapshot current state first so rollback is itself reversible
        redo_chk = self.create_checkpoint(target.turn_index, len(messages), f"auto-backup-before-{target.checkpoint_id}")

        # 2. Surgically delete ONLY shadow-tracked files added after target (leaves .env/node_modules safe)
        for rel_path in sorted(self._list_tree_files(redo_chk.tree_sha) - self._list_tree_files(target.tree_sha)):
            full = (self.workspace / rel_path).resolve()
            if full.is_relative_to(self.workspace) and full.exists():
                full.unlink()

        # 3. Restore target tree contents
        self._run_git("read-tree", "--reset", target.tree_sha)
        self._run_git("checkout-index", "-a", "-f")

        # 4. Rewind conversation or inject sync notice to prevent split-brain
        if rewind_chat:
            return messages[: target.message_count], redo_chk
        updated = list(messages)
        updated.append({
            "role": "user",
            "content": f"[System Notice: Workspace reverted to {target.checkpoint_id} ({target.label}). Re-read files before editing.]",
        })
        return updated, redo_chk
```

---

## 8. Key Takeaways & Quick Self-Check

- **Checkpointing is two-dimensional:** Coordinate both **filesystem state** and **conversation memory**, supporting code+chat, code-only (with sync notice), or chat-only rewinds.
- **Stay invisible to user Git:** Choose per-turn copy-before-write (instant, misses shell edits) or shadow Git `write-tree` (captures shell edits, deduplicated, zero hook friction).
- **Sanitize env vars & ignore rules:** Strip `GIT_*`, exclude `.git/` and heavy dirs, and delete only `current_tree - target_tree` on restore.
- **Guard irreversible boundaries:** Classify tools by reversibility and require approval + dry-runs before external side effects.
- **Make rollback reversible:** Always save a pre-rollback snapshot before rewinding.

### Quick Self-Check

1. **Why is `git write-tree` often preferred over `git commit` inside a shadow Git checkpoint engine?**
   <details><summary>Show Answer</summary>
   `git write-tree` is a low-level Git plumbing command that writes the staged index directly into a deduplicated Tree object without invoking user Git hooks (like Husky/pre-commit), requiring `user.name`/`user.email` config, or triggering GPG signing prompts. Pairing it with `commit-tree` + `update-ref` pins the snapshot against garbage collection while staying fast and completely hook-free.
   </details>

2. **A user runs `/rewind` in "Restore Code Only" mode (keeping their chat history). What breaks if the harness doesn't append a notice to the conversation?**
   <details><summary>Show Answer</summary>
   You get **state split-brain**: the LLM's conversation history still claims the later file edits exist on disk, even though the harness reverted them. On the next turn, the model will try to patch lines that no longer exist or assume refactored functions are still present. Injecting a concise system notice tells the model that disk was reverted and to re-read files before editing.
   </details>

3. **What is the biggest blind spot of per-turn file backups (copy-before-write in `edit_file`/`write_file`) compared to a shadow Git repository?**
   <details><summary>Show Answer</summary>
   Per-turn file backups only intercept mutations made through the harness's built-in file tools. If the agent runs a shell command (`bash`) that modifies or deletes files (such as `rm`, `mv`, `sed -i`, or a code-generation script) per-turn file backups never saw those writes and cannot roll them back.
   </details>

4. **Why is running `git clean -fdx` dangerous when rolling back a shadow Git checkpoint?**
   <details><summary>Show Answer</summary>
   The `-x` flag tells Git to delete **ignored** untracked files too, which wipes out `.env` secret files, local SQLite databases, IDE settings, and `node_modules/`. Instead, compute the exact set difference between the current shadow tree and the target shadow tree and delete only files created *after* the target checkpoint.
   </details>

---

[← 35. Client-Server Protocols (JSON-RPC, ACP, Daemon Architecture)](../06-extensibility-and-interfaces/35-client-server-protocols-json-rpc-acp-daemon-architecture.md) | [Table of Contents](../README.md) | [37. Transcript Logging & Deterministic Replay →](./37-transcript-logging-and-deterministic-replay.md)
