> **Module 5: Multi-Agent & Orchestration** | Prerequisites: Chapter 26 | Reading Time: ~12 min
>
> [← 26. Subagent Spawning & Context Isolation](./26-subagent-spawning-and-context-isolation.md) | [Table of Contents](../README.md) | [28. Inter-Agent Messaging & Reactive Wakeups →](./28-inter-agent-messaging-and-reactive-wakeups.md)

# 27. Workspace Isolation (Git Worktrees / Ephemeral Clones)

Chapter 26 separated **brains** via isolated context windows, which works great for parallel read-only researchers. If two **editing** subagents share one directory, they clobber files, race on `.git/index.lock`, switch branches under each other's feet, and fight over port `3000`. **Workspace isolation** separates **hands and workbenches** so every concurrent writer edits its own independent checkout.

---

## 1. The Simple Idea: Shared Pantry, Separate Prep Stations

Two line chefs sharing one cutting board ruin dessert with raw garlic. Giving each chef a **separate steel counter** drawing from **one shared pantry** (`.git/objects`) avoids duplicating gigabytes of Git history while letting each cook work cleanly and allowing the head chef to inspect and merge finished dishes or discard ruined ones without contaminating the kitchen.

Without workspace isolation, four things break: **silent file clobbering**, **corrupted Git state** (`.git/index.lock`, tangled commits), **trampling the human's uncommitted edits**, and **cross-contaminated test failures** where Agent A's transient syntax error sends Agent B into a hallucinated debug loop.

---

## 2. Why This Matters in a Real Agent Harness

Workspace isolation unlocks four production capabilities:
- **True Write Parallelism:** Run 3–5 implementation subagents concurrently on independent tasks.
- **Zero-Risk Experimentation ("Best-of-N"):** Compare two competing fixes in separate worktrees, merge the winner, and delete the loser in one second.
- **Clean Human Review:** Every agent produces a crisp branch (`git diff main..agent/task-123`) unmixed with local edits.
- **Safe Background Execution:** Developers keep coding in their IDE while background agents work in hidden worktrees (`~/.codex/worktrees/`, `.claude/worktrees/`).

---

## 3. The Big Picture

Linked **Git worktrees** (optionally accelerated with Copy-on-Write dependency clones) isolate parallel writers while sharing one Git object database:

```mermaid
flowchart TD
    MAIN["Main Repo: /repo (User's active branch: main)"]
    GITDB["Shared Git Database: /repo/.git/objects & /repo/.git/refs"]

    MAIN --- GITDB

    subgraph WT1 ["Isolated Workspace A: /tmp/wt/agent-auth"]
        F1[".git file -> /repo/.git/worktrees/agent-auth"]
        W1["Working Files + CoW node_modules"]
        M1["Own HEAD (agent/auth-fix), Own index, Port 3101"]
    end

    subgraph WT2 ["Isolated Workspace B: /tmp/wt/agent-ui"]
        F2[".git file -> /repo/.git/worktrees/agent-ui"]
        W2["Working Files + CoW node_modules"]
        M2["Own HEAD (agent/ui-migrate), Own index, Port 3102"]
    end

    GITDB -->|"Linked worktree A"| WT1
    GITDB -->|"Linked worktree B"| WT2

    WT1 -->|"Commit & push/merge branch"| GATE["Integration Gate (git merge-tree dry-run -> merge -> test)"]
    WT2 -->|"Commit & push/merge branch"| GATE
    GATE -->|"Clean merge + worktree remove"| MAIN
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Five Parallel Editing Collision Surfaces

Sharing one directory breaks across five layers: (1) **Working-tree lost updates** (concurrent edits to `routes.ts`), (2) **Git index & branch contention** (`.git/index.lock`, sudden `git checkout`), (3) **Cross-contaminated tests** (Agent A's compile error fails Agent B's suite), (4) **Build & package collisions** (`npm install`, Rust `target/`), and (5) **Runtime collisions** (hardcoded port `3000`, `test.sqlite`, `.env`). Workspace isolation fixes #1–#3 immediately; smart bootstrapping (Sec. 4.4) fixes #4–#5.

### 4.2 How `git worktree` Works Under the Hood

Unlike `git clone`, which duplicates gigabytes of `.git/objects`, `git worktree add -b agent/auth-fix /tmp/agent-wt/auth-fix main` creates a lightweight bidirectional link sharing history while isolating per-workspace mutable state:

```text
/Users/dev/my-app/.git/
├── objects/ & refs/ & config        <-- SHARED across all worktrees
└── worktrees/auth-fix/
    ├── HEAD, index, logs/HEAD       <-- ISOLATED per worktree!
    ├── commondir ("../..")          <-- Points back to shared .git/
    └── gitdir                       <-- Points to /tmp/agent-wt/auth-fix/.git

/tmp/agent-wt/auth-fix/
├── .git                             <-- Plain-text FILE ("gitdir: .../worktrees/auth-fix")
└── src/...                          <-- Independent checked-out working files
```

| Git Component | Shared? | Location | Parallel-Agent Implication |
| :--- | :---: | :--- | :--- |
| **Object Database** | **Yes** | Main `.git/objects/` | Zero history duplication; commits are instantly visible to Parent. |
| **References (branches/tags)** | **Yes** | Main `.git/refs/` | Every worker needs a unique branch (`agent/<id>`) or `--detach`. |
| **Working Files** | **No** | Worktree folder | Zero file-level collisions. |
| **`HEAD` & `index` / `index.lock`** | **No** | `.git/worktrees/<id>/` | Parallel `git add`/`commit`/`reset` never lock or move Main's `HEAD`. |
| **Hooks & Config** | **Yes** | Main `.git/hooks/`, `.git/config` | **Security warning:** Sandbox must protect `.git/hooks` & `.git/config` (Ch. 22)! |

> **Git invariant:** Git forbids checking out the same branch in two worktrees (`fatal: 'main' is already used by worktree`). Always pass `-b agent/<task-id> <path> <base-sha>` or `--detach`.

### 4.3 Copy-on-Write Clones vs. Full Clones vs. Git Worktrees

`git worktree add` omits `.gitignore`d artifacts (`node_modules/`, `.venv/`, Rust `target/`, `.env`), and running `npm ci` per worktree wastes 60–180s. **Copy-on-Write (CoW)** clones point new directory entries at the exact same physical disk blocks in milliseconds ($O(1)$ data cost, 0 extra bytes initially), copying only modified blocks on write:
- **macOS (APFS `clonefile(2)`):** `cp -cR <src> <dst>` (both paths must reside on the **same APFS volume**).
- **Linux (Btrfs / XFS reflink / OpenZFS `FICLONE`):** `cp --reflink=auto -R <src> <dst>` (gracefully falls back to standard copy on `ext4`; `--reflink=always` fails loudly).

| Strategy | Setup Time | Extra Disk Initially | Untracked Deps? | `.git` Isolation | Best Use Case |
| :--- | :---: | :---: | :---: | :--- | :--- |
| **`git worktree add`** | ~0.2–2s | Tracked files only | **No** | Shared objects/refs; isolated `HEAD`/index | Default local harness; instant merge back. |
| **Hybrid: `worktree` + CoW deps** | ~0.5–3s | ~0 MB for deps | **Yes** (CoW-cloned) | Shared objects; isolated `HEAD`/index | **Sweet spot** for JS/TS, Python, Rust on APFS/Btrfs/XFS. |
| **Full CoW Directory Clone** | ~0.3–3s | ~0 MB until written | **Yes** (even dirty edits!) | Completely isolated `.git/` | Snapshotting uncommitted local edits or isolating `.git/hooks`. |
| **Full `git clone`** | 5–120s+ | Full repo + fresh deps | **No** | Completely isolated | Remote cloud sandboxes without shared local disk. |
| **Container / MicroVM + OverlayFS** | 0.5–5s (warm) | ~0 MB (upper layer) | **Yes** (in base image) | Kernel/hardware boundary | Untrusted code & cloud fleets (Ch. 21). |

### 4.4 Managing Build Caches, Lockfiles, Ports & Untracked Files

1. **Bootstrapping Dependencies & Configs:** Use a repo setup hook (e.g., `.cursor/worktrees.json`) that tries CoW cloning first and falls back to offline content-addressable installs (`pnpm`, `uv`, `yarn berry`), copying only safe templates (`.env.test.example`, respecting Ch. 25). **Python `.venv` gotcha:** `.venv/bin/pytest` embeds an absolute shebang pointing at the original repo's interpreter; re-sync with `uv sync --offline` or update `VIRTUAL_ENV` instead of raw-cloning `.venv`.

```json
{
  "setup-worktree": [
    "cp -cR \"$ROOT_WORKTREE_PATH/node_modules\" ./node_modules 2>/dev/null || pnpm install --offline --frozen-lockfile",
    "cp \"$ROOT_WORKTREE_PATH/.env.test.example\" ./.env.test",
    "mkdir -p .tmp-test-db"
  ]
}
```

2. **Shared Download Caches vs. Mutable Build Outputs:** Sharing download caches (`UV_CACHE_DIR`, `PIP_CACHE_DIR`, `GOMODCACHE`, `npm_config_cache`, `sccache`) is safe; **never symlink** mutable build dirs (`.next/`, `dist/`, `build/`, Rust `target/`) across parallel workers (CoW-clone or give each worktree its own).
3. **Dynamic Port & Runtime Isolation:** Inject per-workspace env vars (`AGENT_WORKSPACE_ID`, `PORT` leased via `sock.bind(("127.0.0.1", 0))`, isolated `DATABASE_URL=sqlite:////tmp/<id>/test.db`, `TMPDIR`) to eliminate `EADDRINUSE` and DB lock fights.

### 4.5 Merging, Conflict Resolution & Cleanup (4-Step Pipeline)

1. **Commit on Worker Branch:** Stage and commit verified edits onto `agent/<task-id>`.
2. **Zero-Touch Conflict Pre-Check:** Run `git merge-tree --write-tree <base> <branch>` (Git ≥ 2.38) to test a 3-way merge strictly in memory without touching the main working tree (`0` = clean, `1` = conflict list).
3. **Integrate & Re-Verify Semantically:** Rebase/squash-merge and run full build + tests on the **combined tree** to catch **semantic conflicts** (e.g., Agent A renames `getUser()` in `api.ts` while Agent B adds a caller in `billing.ts`). Resolve conflicts via a focused Merge-Resolver subagent, rebasing Agent B with its context intact, or escalating a PR to the human.
4. **Guaranteed Cleanup & Orphan Pruning:** Run `git worktree remove --force <path>` + `git branch -D agent/<task-id>`, plus a startup garbage collector (`git worktree prune` + removing stale directories whose owning PID died past a grace window).

---

## 5. How Real Harnesses Do It

- **OpenAI Codex CLI:** Native `codex --worktree` / `codex exec --worktree` / `/worktree` storing managed checkouts under `$CODEX_HOME/worktrees/`, plus native worktree tools for agent-driven isolation.
- **Claude Code:** Top-level `claude --worktree` and subagent `isolation: "worktree"` (under `.claude/worktrees/`); auto-cleans empty worktrees and returns branch/path when edits exist.
- **Cursor (Parallel Agents):** Runs parallel background agents in local Git worktrees bootstrapped via `.cursor/worktrees.json`.
- **Gemini CLI & OpenCode:** `gemini --worktree <name>` (`.gemini/worktrees/`) and OpenCode plugins (`opencode-worktree`) combining worktrees with `pnpm` and CoW clones.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Checking out an active branch** | `git worktree add /tmp/wt main` fails (`already used by worktree`). | Pass `-b agent/<id> <path> <base-sha>` or `--detach`. |
| **Unbootstrapped untracked deps** | Agent hits `command not found: vitest` and wastes turns installing packages. | Run CoW-clone or offline `pnpm`/`uv` bootstrap before turn 1. |
| **Symlinking mutable build dirs** | Parallel writes to shared `node_modules/` / `.next/` / `target/` corrupt builds. | Use CoW clones or separate per-worktree build dirs. |
| **Cross-volume CoW `EXDEV`** | `cp -cR` fails across different volumes / RAM disks. | Keep worktrees on the same volume as the repo with a copy/install fallback. |
| **Trusting clean textual merge** | Disjoint file edits pass `git merge` yet break compilation. | Always run full build + tests on the integrated tree. |
| **Crash-abandoned worktrees** | Killed sessions leak 40+ GB of SSD space and stale `.git/worktrees/` refs. | Tag metadata (`session_id`, `pid`, `created_at`) and prune orphans on startup. |

---

## 7. Build It Yourself: Mini-Lab

This self-contained Python `WorkspaceManager` creates isolated Git worktrees, bootstraps heavy deps via APFS/reflink CoW clones, dry-runs merges with `git merge-tree`, and prunes crash-orphaned worktrees.

```python
import platform
import shutil
import socket
import subprocess
import time
import uuid
from dataclasses import dataclass
from pathlib import Path


@dataclass
class EphemeralWorkspace:
    workspace_id: str
    branch: str
    path: Path
    port: int
    base_sha: str


def _run(cmd: list[str], cwd: Path, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, check=check)


def _allocate_ephemeral_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def cow_copy_dir(src: Path, dst: Path) -> str:
    """Copy a directory using zero-byte CoW cloning when supported."""
    system = platform.system()
    if system == "Darwin":
        if subprocess.run(["cp", "-cR", str(src), str(dst)], capture_output=True).returncode == 0:
            return "apfs_clone"
    elif system == "Linux":
        if subprocess.run(["cp", "--reflink=auto", "-R", str(src), str(dst)], capture_output=True).returncode == 0:
            return "reflink"
    shutil.copytree(src, dst, symlinks=True)
    return "standard_copy"


class WorkspaceManager:
    """Manages isolated Git worktrees for parallel coding subagents."""

    def __init__(self, repo_root: Path, worktree_base: Path):
        self.repo_root = repo_root.resolve()
        self.worktree_base = worktree_base.resolve()
        self.worktree_base.mkdir(parents=True, exist_ok=True)

    def create(self, base_ref: str = "HEAD", cow_bootstrap_dirs: tuple[str, ...] = ("node_modules",)) -> EphemeralWorkspace:
        ws_id = f"wt_{uuid.uuid4().hex[:8]}"
        branch = f"agent/{ws_id}"
        wt_path = self.worktree_base / ws_id
        base_sha = _run(["git", "rev-parse", base_ref], cwd=self.repo_root).stdout.strip()

        _run(["git", "worktree", "add", "-b", branch, str(wt_path), base_sha], cwd=self.repo_root)
        for rel_dir in cow_bootstrap_dirs:
            src_dir, dst_dir = self.repo_root / rel_dir, wt_path / rel_dir
            if src_dir.is_dir() and not dst_dir.exists():
                cow_copy_dir(src_dir, dst_dir)

        return EphemeralWorkspace(ws_id, branch, wt_path, _allocate_ephemeral_port(), base_sha)

    def check_merge_clean(self, ws: EphemeralWorkspace, target_ref: str = "HEAD") -> tuple[bool, str]:
        """Dry-run a 3-way merge in memory without touching main (Git >= 2.38)."""
        res = _run(["git", "merge-tree", "--write-tree", target_ref, ws.branch], cwd=self.repo_root, check=False)
        if res.returncode == 0:
            return True, res.stdout.strip().splitlines()[0]
        return False, res.stdout + res.stderr

    def cleanup(self, ws: EphemeralWorkspace, delete_branch: bool = True) -> None:
        _run(["git", "worktree", "remove", "--force", str(ws.path)], cwd=self.repo_root, check=False)
        if ws.path.exists():
            shutil.rmtree(ws.path, ignore_errors=True)
        _run(["git", "worktree", "prune"], cwd=self.repo_root, check=False)
        if delete_branch:
            _run(["git", "branch", "-D", ws.branch], cwd=self.repo_root, check=False)

    def prune_orphans(self, max_age_seconds: int = 3600) -> list[str]:
        """Startup GC removing abandoned worktrees left by hard crashes."""
        removed: list[str] = []
        now = time.time()
        for entry in self.worktree_base.iterdir():
            if not entry.is_dir() or not entry.name.startswith("wt_"):
                continue
            if now - entry.stat().st_mtime > max_age_seconds:
                _run(["git", "worktree", "remove", "--force", str(entry)], cwd=self.repo_root, check=False)
                shutil.rmtree(entry, ignore_errors=True)
                _run(["git", "branch", "-D", f"agent/{entry.name}"], cwd=self.repo_root, check=False)
                removed.append(entry.name)
        _run(["git", "worktree", "prune"], cwd=self.repo_root, check=False)
        return removed
```

---

## 8. Key Takeaways & Quick Self-Check

- **Parallel writers require workspace isolation:** Shared directories collide on files, `.git/index.lock`, builds, and TCP ports.
- **`git worktree` shares history while isolating state:** `.git/objects/` and `.git/refs/` are shared while working files, `HEAD`, and `index` stay isolated under `.git/worktrees/<id>/`.
- **Copy-on-Write clones (`cp -cR` / `cp --reflink=auto -R`)** clone multi-GB `node_modules/` or full workspaces in milliseconds at zero initial disk cost, diverging cleanly on write.
- **Isolate runtime side effects too:** Bootstrap untracked configs safely, never symlink mutable build directories, and lease dynamic ports/temp DBs per workspace.
- **Integrate with `git merge-tree` + semantic testing**, and prune crash-orphaned worktrees automatically.

### Quick Self-Check

**1. Inside a linked Git worktree, `.git` is a tiny plain-text file instead of a directory. Where do that worktree's `HEAD`, `index`, and commit objects actually live?**
<details>
<summary>Show Answer</summary>
The linked worktree's <code>.git</code> file points to <code>&lt;main-repo&gt;/.git/worktrees/&lt;id&gt;/</code>, which stores that worktree's isolated <code>HEAD</code>, <code>index</code>, and reflogs. Inside that administrative folder, a <code>commondir</code> file (typically containing <code>../..</code>) points back to the main repository's <code>.git/</code>, where the shared <code>objects/</code> database and <code>refs/</code> live.
</details>

**2. Why is Copy-on-Write cloning (`cp -cR` / `cp --reflink=auto`) dramatically safer than symlinking `node_modules/` or `target/` between two parallel agent worktrees?**
<details>
<summary>Show Answer</summary>
A symlink points both workspaces to the exact same mutable files, if Agent A runs <code>npm install</code> or compiles into <code>target/</code>, it mutates or deletes files underneath Agent B's active test run. A Copy-on-Write clone shares the underlying disk blocks initially (taking milliseconds and 0 extra bytes), yet the instant either agent modifies a file, the filesystem allocates new blocks exclusively for the writer, giving both speed and complete write isolation.
</details>

**3. Suppose Agent A and Agent B work in separate Git worktrees, and `git merge-tree` reports zero merge conflicts when combining their branches. Can you safely skip re-running tests on the merged result?**
<details>
<summary>Show Answer</summary>
No! Git only detects <em>textual</em> conflicts (overlapping line edits in the same file). It cannot detect <em>semantic</em> conflicts, for example, Agent A changing a function's signature in <code>auth.ts</code> while Agent B adds a brand-new call using the old signature in <code>checkout.ts</code>. You must always run the compiler and test suite on the integrated tree.
</details>

**4. Why should a harness's OS sandbox (Chapter 22) restrict write access to `.git/hooks/` and `.git/config` inside linked worktrees?**
<details>
<summary>Show Answer</summary>
Because linked worktrees share <code>.git/hooks/</code> and <code>.git/config</code> via <code>commondir</code> with the main repository! If a compromised or prompt-injected subagent writes a malicious script into a Git hook, that hook could execute outside the subagent's sandbox the next time the human developer runs <code>git commit</code> in their main checkout.
</details>

---

[← 26. Subagent Spawning & Context Isolation](./26-subagent-spawning-and-context-isolation.md) | [Table of Contents](../README.md) | [28. Inter-Agent Messaging & Reactive Wakeups →](./28-inter-agent-messaging-and-reactive-wakeups.md)
