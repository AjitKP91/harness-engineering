> **Module 3: Tools & Workspace Interaction** | Prerequisites: Module 1 & Chapter 14 | Reading Time: ~13 min
>
> [← 16. AST & Language Server Protocol (LSP) Integration](./16-ast-and-language-server-protocol-lsp-integration.md) | [Table of Contents](../README.md) | [18. Background Processes & Async Notifications →](./18-background-processes-and-async-notifications.md)

# 17. Shell & PTY Session Management

To verify fixes, agents must run compilers, tests, and `git` commands via a **shell tool**. Naive `subprocess.run()` wrappers quickly break: commands hang silently in pagers or password prompts, `cd` forgets state, ANSI spinners burn tokens, and timed-out shells leak orphan child processes holding ports like `3000`.

---

## 1. The Simple Idea: Mail-Slot Notes vs. a Live Workbench Intercom

Think of two ways to coordinate with a mechanic in a garage:
1. **Mail-slot notes (Stateless `exec`):** Each note spawns a fresh mechanic at the front door who runs one check and vanishes, remembering no prior `cd` or activated virtualenv.
2. **Live intercom (Persistent PTY):** One mechanic stays at the workbench holding your directory, env vars, and open tools, able to answer interactive `y/n` prompts.

**What breaks without careful shell management?** Silent `cd` amnesia; forever hangs (`less`, `git` password prompts); ANSI/progress-bar token bloat; and orphaned grandchildren holding TCP ports (`EADDRINUSE`) after timeouts.

---

## 2. Why This Matters in a Real Agent Harness

- **Reliability:** Missing `$PATH` entries or hanging pagers cut off the agent's ground-truth compiler/test feedback.
- **Latency:** Making interactive prompts **fail fast** turns a 120s freeze into a 50ms error the model fixes immediately.
- **Token efficiency:** Stripping ANSI codes and collapsing `\r` spinners keeps logs crisp (working with Ch. 11).
- **Host hygiene:** Process-group isolation guarantees cancelled or timed-out commands never leak background workers or bound ports.

---

## 3. The Big Picture

Every command passes through approval/sandbox checks, non-interactive env armor, process-group isolation, timeout enforcement, ANSI cleanup, and truncation:

```mermaid
flowchart TD
    LLM["LLM emits run_shell tool call"] --> POLICY["Approval & Sandbox Gate (Ch. 21-23)"]
    POLICY --> ENV["Inject Non-Interactive Env Armor (PAGER=cat, CI=true, GIT_TERMINAL_PROMPT=0)"]
    ENV --> MODE{"Execution Mode?"}

    MODE -- "Stateless Exec (Default for parallel/clean runs)" --> EXEC["Spawn in new Process Group via setsid() with stdin=DEVNULL"]
    MODE -- "Persistent PTY (Stateful / interactive sessions)" --> PTY["Write command + unique UUID sentinel to PTY Controller (master)"]

    EXEC --> WATCH["Timeout Watchdog & Stream Capture"]
    PTY --> LINE["OS Kernel Line Discipline + PTY Worker (slave) running bash/zsh"]
    LINE --> WATCH

    WATCH -- "Timed out or User Cancelled" --> KILL["Send SIGTERM to -PGID -> grace wait -> SIGKILL to -PGID"]
    WATCH -- "Completed normally" --> CLEAN["Strip ANSI codes, collapse CR spinners, extract Exit Code & CWD"]
    KILL --> CLEAN

    CLEAN --> TRUNC["Truncate / Offload Huge Output (Ch. 11)"]
    TRUNC --> RESULT["Return structured tool_result to LLM"]
```

---

## 4. Deep Dive

### 4.1 Stateless Subprocess (`exec`) vs. Persistent PTY

| Dimension | Stateless Subprocess (`exec`) | Persistent Interactive PTY |
| :--- | :--- | :--- |
| **State (`cd`, `export`, `venv`)** | None unless passed explicitly via `workdir`/`env` or `&&` | Built-in across turns |
| **Parallel tool calls (Ch. 04)** | **Safe & independent** | **Serialized** (shared PTY scrambles concurrent output) |
| **Exit code & completion** | **Exact** from OS kernel on exit | **Sentinel-based** (`__DONE_<uuid>__:$?`) |
| **Interactive TUIs / REPLs** | Fail (`isatty() == False`) | Supported (`isatty() == True`) |
| **Output buffering** | 4–8 KB block buffering over pipes (`PYTHONUNBUFFERED=1` needed) | Line-buffered by default |
| **Failure blast radius** | Isolated to one command | Unclosed quote or hung job wedges the shared shell |

**Hybrid default:** Use **stateless subprocesses** (with explicit `workdir` and a cached startup env snapshot) for parallel/one-shot runs, and spin up a **PTY** only for stateful/interactive sessions. Always document in the schema if `cd` does not persist.

---

### 4.2 How a PTY Works in Plain English

A **PTY (Pseudo-Terminal)** is a kernel-managed software terminal with two halves (Controller/master in your harness, Worker/slave attached to `bash`/`zsh`):

```mermaid
flowchart LR
    subgraph Host["Your Agent Harness"]
        Ctrl["PTY Controller\n(formerly 'master')"]
    end
    subgraph Kernel["OS Kernel"]
        LD["Line Discipline"]
    end
    subgraph Child["Shell / Child Command"]
        Worker["PTY Worker (slave)\n/dev/pts/4 or /dev/ttys\nstdin(0) · stdout(1) · stderr(2)"]
    end

    Ctrl -->|"write()"| LD --> Worker
    Worker --> LD -->|"read()"| Ctrl
```

Four essentials to know:
1. **Standard streams (`0` `stdin`, `1` `stdout`, `2` `stderr`):** Pipes keep `stdout` and `stderr` separate; a single PTY merges them chronologically like a real screen.
2. **`isatty()` buffering:** Over a PTY (`isatty == True`), tools line-buffer and emit colors/pagers. Over a pipe (`isatty == False`), Python and C `stdio` block-buffer 4–8 KB (appearing silent until exit unless `PYTHONUNBUFFERED=1` is set).
3. **Line discipline & window size:** Translates `Ctrl+C` → `SIGINT` (canonical cooked mode vs. raw mode for `vim`/`fzf`) and sets virtual dimensions (`24×120` via `TIOCSWINSZ`; leaving width `0` or `80` breaks tables/CLIs).
4. **ANSI escape codes & `\r` spinners:** Keep raw ANSI only for human TUI rendering (Ch. 34); **always strip ANSI codes and collapse `\r` overwrites** before sending output to the LLM.

---

### 4.3 `PATH` Inheritance, `cwd`, Exit Codes & Random Sentinels

- **`PATH` Inheritance Trap:** Spawning `/bin/sh -c` skips `.zshrc`/`.bashrc` (where `nvm`, `pyenv`, `mise`, Homebrew, and Cargo live), causing exit `127` (`command not found`). Inherit the parent terminal's env when launched from CLI, or for desktop/IDE daemons take a **one-time login shell snapshot** (`zsh -l -i -c 'env -0'`) at startup so you don't pay 300–800ms shell-init lag on every tool call.
- **Working directory (`cwd`):** Report updated `cwd` back to the model and guard against silent drift outside the workspace root.
- **Exit codes:** Always return exact exit codes (`0` = ok, `1–125` = failure, `126` = not executable, `127` = not found, `128+N` = killed by signal: `130` `SIGINT`, `137` `SIGKILL`/OOM, `143` `SIGTERM`), even when stdout is empty (e.g., `grep` exit `1` = zero matches).
- **Random per-command PTY sentinels:** Wrap PTY commands with a fresh random hex token (`__DONE_<hex>__:$__rc:$PWD`) so neither normal output nor untrusted repo text can spoof early completion.

---

### 4.4 Non-Interactive Armor Kit (Preventing Hang Traps)

| Hang Trap | Why It Freezes | Harness Defense |
| :--- | :--- | :--- |
| **Pagers (`git log/diff`, `man`, `kubectl`)** | Opens `less` waiting for `q`. | `PAGER=cat`, `GIT_PAGER=cat`, `MANPAGER=cat`, `LESS=-FRX` |
| **Git auth & editors (`git commit/push`)** | Prompts for password or opens `vim`. | `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, `EDITOR=true`, `VISUAL=true` |
| **Node CLIs (`npx`, `vitest`, `jest`)** | Asks `(y)` or enters watch mode. | `CI=true`, `NPM_CONFIG_YES=true`, `YARN_ENABLE_IMMUTABLE_INSTALLS=false` |
| **Package managers (`apt`, `pip`, `brew`)** | Prompts for timezone/credentials. | `DEBIAN_FRONTEND=noninteractive`, `PIP_NO_INPUT=1`, `HOMEBREW_NO_AUTO_UPDATE=1` |
| **SSH / `git clone ssh://`** | Prompts host-key `(yes/no)` or passphrase. | `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` |
| **`sudo`** | Waits for password on `/dev/tty`. | Block blind `sudo`; if ever allowed, require `sudo -n` (fail fast). |
| **Color / fancy TUIs** | Cursor escape soup breaks parsing. | `NO_COLOR=1`, `FORCE_COLOR=0`, `TERM=dumb` (non-TTY). |

Always connect `stdin=subprocess.DEVNULL` on stateless runs so unexpected prompts immediately get `EOF`. *(Watch out for one `CI=true` quirk: some linters like CRA/Next.js promote warnings to fatal errors under `CI=true`, so let projects override env vars when needed.)*

---

### 4.5 Process Groups (`PGID`) & Cleanly Killing Child Trees

Calling `proc.kill()` on `bash -c "npm test"` kills **only `bash`**, reparenting `npm`, `vitest`, and test workers to PID 1 as CPU-burning, port-holding orphans:

```mermaid
flowchart TD
    H["Agent Harness (PID 500, PGID 500)"]
    Sh["/bin/bash -c 'npm test' (PID 1000, PGID 1000)\nproc.kill() ONLY kills this!"]
    Npm["npm test (PID 1001, PGID 1000)\nSTILL ALIVE (orphaned -> PID 1)"]
    Vitest["node vitest (PID 1002, PGID 1000)\nSTILL ALIVE (holding port 5173!)"]
    Worker["worker (PID 1003, PGID 1000)\nSTILL ALIVE (burning 100% CPU!)"]

    H --> Sh --> Npm --> Vitest --> Worker
```

**Unix fix (`setsid` + `-PGID`):** Spawn with `start_new_session=True` (`setsid()`), detaching from your controlling terminal and making `proc.pid` the new `PGID` inherited by every descendant. On timeout/cancel:
1. Send `SIGTERM` to `-PGID` (`os.killpg(pgid, signal.SIGTERM)`) for graceful lock/DB cleanup.
2. Wait a short grace period (`2–5s`).
3. Send uncatchable `SIGKILL` to `-PGID`.
4. Call `proc.wait()` to reap zombies (`Z` state).

*(Windows: assign children to a **Job Object** with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, or fall back to `taskkill /PID <pid> /T /F`.)*

---

## 5. How Real Harnesses Do It

- **OpenAI Codex CLI (`unified_exec`):** Allocates PTYs routed through Seatbelt/Landlock sandboxes and approval gates, with `/ps` and `/stop` tracking for background terminals.
- **Claude Code:** Caches a one-time shell snapshot under `~/.claude/shell-snapshots/` for fast `PATH`/alias inheritance, enforces workspace-root CWD guardrails, and prefers explicit `cd subdir && ...` or `.venv/bin/python`.
- **SWE-agent & SWE-ReX:** Runs persistent `bash` PTYs via Python `pexpect` with sentinel prompts across local or remote Docker/Modal runtimes.
- **Gemini CLI:** Uses `node-pty` by default for full interactive/TUI support, falling back cleanly to standard `child_process` pipes when native bindings aren't available.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Killing `proc.pid` instead of `-PGID` (leaks port-holding children) | Spawn with `start_new_session=True` and signal `-PGID` (`SIGTERM` → grace → `SIGKILL` → `wait()`). |
| Backgrounded grandchild (`server &`) holding `stdout` open so `communicate()` hangs | Read streams asynchronously with exit checks + drain timeout, and manage daemons explicitly (Ch. 18). |
| Raw ANSI codes and `\r` progress bars burning 12k tokens | Strip ANSI CSI/OSC codes and keep only the last `\r` frame before sending to the LLM. |
| Parallel tool calls writing into one shared persistent PTY | Serialize persistent PTY access with a lock, or use stateless `exec` for parallel calls. |
| Hardcoded PTY sentinel (`===DONE===`) matched inside `grep` output | Generate a fresh random token (`secrets.token_hex(8)`) per command. |
| Missing `TERM` or `TERM=dumb` crashing `tput` inside PTYs | Inside PTYs set `TERM=xterm-256color`, `COLUMNS=120`, `LINES=40`, `NO_COLOR=1`, plus ANSI stripping. |

---

## 7. Build It Yourself: Mini-Lab

Below is a runnable **Python `SafeShellRunner`** implementing non-interactive env armor, `setsid()` process-group isolation, escalating `SIGTERM` → `SIGKILL` tree cleanup, ANSI/`\r` sanitization, structured exit results, plus a random-token PTY sentinel helper.

```python
import os
import re
import secrets
import signal
import subprocess
import time
from dataclasses import dataclass

ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")


def clean_terminal_output(raw: str) -> str:
    """Strip ANSI escape sequences and collapse carriage-return progress spinners."""
    no_ansi = ANSI_RE.sub("", raw).replace("\r\n", "\n")
    return "\n".join(line.rsplit("\r", 1)[-1] if "\r" in line else line for line in no_ansi.split("\n"))


def build_non_interactive_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(base_env if base_env is not None else os.environ)
    env.update({
        "CI": "true", "PAGER": "cat", "GIT_PAGER": "cat", "MANPAGER": "cat",
        "GIT_TERMINAL_PROMPT": "0", "GIT_EDITOR": "true", "EDITOR": "true", "VISUAL": "true",
        "DEBIAN_FRONTEND": "noninteractive", "PIP_NO_INPUT": "1", "NPM_CONFIG_YES": "true",
        "NO_COLOR": "1", "TERM": "xterm-256color", "COLUMNS": "120", "PYTHONUNBUFFERED": "1",
    })
    return env


@dataclass
class ShellResult:
    exit_code: int
    output: str
    timed_out: bool
    duration_ms: int
    cwd: str


class SafeShellRunner:
    """Stateless shell runner with -PGID tree killing and non-interactive armor."""

    def __init__(self, workspace_root: str, env_snapshot: dict[str, str] | None = None) -> None:
        self.workspace_root = os.path.realpath(workspace_root)
        self.env = build_non_interactive_env(env_snapshot)

    def _kill_group(self, pgid: int, grace_s: float = 3.0) -> None:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            return
        deadline = time.monotonic() + grace_s
        while time.monotonic() < deadline:
            try:
                os.killpg(pgid, 0)  # Probe if any member is still alive
            except ProcessLookupError:
                return
            time.sleep(0.05)
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def run(self, command: str, cwd: str | None = None, timeout_s: float = 30.0) -> ShellResult:
        workdir = os.path.realpath(cwd or self.workspace_root)
        start = time.monotonic()
        proc = subprocess.Popen(
            ["/bin/bash", "-c", command],
            cwd=workdir, env=self.env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, errors="replace", start_new_session=True,  # setsid(): PGID == proc.pid
        )
        timed_out = False
        try:
            raw_out, _ = proc.communicate(timeout=timeout_s)
        except subprocess.TimeoutExpired as exc:
            timed_out = True
            partial = exc.output.decode("utf-8", "replace") if isinstance(exc.output, bytes) else (exc.output or "")
            self._kill_group(proc.pid)
            try:
                tail, _ = proc.communicate(timeout=2.0)
            except subprocess.TimeoutExpired:
                tail = ""
                proc.wait()
            raw_out = f"{partial}{tail or ''}\n[Harness: timed out after {timeout_s:.1f}s; process group terminated]"

        return ShellResult(
            exit_code=proc.returncode if proc.returncode is not None else -1,
            output=clean_terminal_output(raw_out),
            timed_out=timed_out,
            duration_ms=int((time.monotonic() - start) * 1000),
            cwd=workdir,
        )


def frame_pty_command(command: str) -> tuple[str, str]:
    """Wrap a persistent PTY command with a unique random sentinel capturing $? and $PWD."""
    token = secrets.token_hex(8)
    wrapped = f"{command}\n__hrc=$?; printf '\\n__DONE_{token}__:%d:%s__\\n' \"$__hrc\" \"$PWD\"\n"
    return wrapped, f"__DONE_{token}__:"
```

---

## 8. Key Takeaways & Quick Self-Check

- **Choose stateless `exec` vs. persistent PTY intentionally:** Stateless subprocesses give exact exit codes and safe parallelism; PTYs keep `cd`/`venv`/interactive fidelity at the cost of sentinel framing and serialization.
- **Understand PTY mechanics:** PTYs set `isatty() == True` (line buffering, colors, prompts) and merge stdout/stderr, requiring ANSI/`\r` sanitization before entering context.
- **Snapshot login `PATH` once and report state explicitly:** Inherit or snapshot login env once at startup, track `cwd`, and always return exact exit codes.
- **Default to non-interactive armor:** Set `PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, `CI=true`, `DEBIAN_FRONTEND=noninteractive`, and `stdin=DEVNULL` so commands fail fast instead of hanging.
- **Spawn with `setsid` and kill by `-PGID`:** Escalate `SIGTERM` → grace wait → `SIGKILL` across the entire tree and reap zombies (using Job Objects on Windows).

### Quick Self-Check

**1. Your agent runs `git diff` via a persistent PTY and freezes for 2 minutes until timeout. Why, and what two environment variables prevent it?**
<details>
<summary>Show Answer</summary>
Inside a PTY, <code>isatty(1)</code> is <code>true</code>, so Git pipes long diffs into <code>less</code>, which waits indefinitely for <code>q</code>. Setting <code>PAGER=cat</code> and <code>GIT_PAGER=cat</code> forces Git to print straight to stdout and exit immediately.
</details>

**2. `subprocess.Popen(["bash", "-c", "npm test"])` times out after 30s. You call `proc.kill()`, yet `node` workers still hold port `3000`. Why?**
<details>
<summary>Show Answer</summary>
<code>proc.kill()</code> only kills the direct child PID (<code>bash</code>); descendants get reparented to PID 1 as orphans. Launch with <code>start_new_session=True</code> (<code>setsid()</code>) and signal the entire process group via <code>os.killpg(pgid, signal.SIGTERM)</code> followed by <code>SIGKILL</code>.
</details>

**3. Why does a Python script over `stdout=PIPE` often stay silent until it exits, whereas the same script prints live in a terminal?**
<details>
<summary>Show Answer</summary>
Standard I/O checks <code>isatty()</code>: terminals use <strong>line buffering</strong>, while pipes switch to <strong>4–8 KB block buffering</strong>. Passing <code>PYTHONUNBUFFERED=1</code> (or using a PTY) restores immediate line streaming.
</details>

**4. Why is a fixed sentinel like `===CMD_END===` dangerous in a persistent PTY?**
<details>
<summary>Show Answer</summary>
If command output or an untrusted repo file contains <code>===CMD_END===</code>, the parser falsely ends early and leaks remaining output into the next tool call, permanently desynchronizing the session. Always generate a fresh random token per command.
</details>

---

[← 16. AST & Language Server Protocol (LSP) Integration](./16-ast-and-language-server-protocol-lsp-integration.md) | [Table of Contents](../README.md) | [18. Background Processes & Async Notifications →](./18-background-processes-and-async-notifications.md)
