> **Module 4: Sandboxing & Security** | Prerequisites: Chapter 17 | Reading Time: ~13 min
>
> [← 20. Browser Automation Integration](../03-tools-and-workspace-interaction/20-browser-automation-integration.md) | [Table of Contents](../README.md) | [22. Filesystem & Network Isolation →](./22-filesystem-and-network-isolation.md)

# 21. OS-Level Sandboxing (macOS Seatbelt, Linux Bubblewrap/Landlock, Containers)

Module 3 gave our agent hands: file patching, search, LSP, shell access, background daemons, MCP, and a browser. Giving a probabilistic model a shell immediately raises the core security question: **what stops a confused model, or malicious text inside a repo, from wiping your home folder or exfiltrating private keys?** This chapter covers **OS-level sandboxing**, from macOS Seatbelt and Linux Bubblewrap/Landlock/`seccomp-bpf` to containers, gVisor, and hardware microVMs.

---

## 1. The Simple Idea

Imagine lending an intern keys to repair a wooden chair:

- **Prompt-only safety** hands them the master key to the whole building (payroll, server room, fire alarm) with a sticky note saying *"Please only touch the chair."*
- **OS-level sandboxing** locks the chair inside a glass-walled workbench room stocked with every tool they need. Outside that room, doors physically do not open, no matter how persuasive a prank note slipped under the door is.

**The sticky note relies on obedience; the locked room relies on physics.** In software, that physics is the **OS kernel** (macOS XNU or Linux), which mediates every **system call (syscall)** such as `open()`, `unlink()`, or `connect()`. OS sandboxing instructs the kernel *before* the command starts to reject any out-of-bounds write or network call across the entire child process tree with `EPERM` ("Operation not permitted").

Without OS-level sandboxing, four things break immediately:
1. **Honest mistakes become disasters:** `rm -rf $BUILD_DIR/*` with an empty variable or wrong working directory.
2. **Hostile dependencies run unchecked:** `npm test` or `pytest` executes arbitrary third-party package code with your full user privileges.
3. **Indirect prompt injection becomes remote code execution:** A poisoned `README.md`, issue comment, or webpage steers the shell (Ch. 24).
4. **Approval fatigue:** Without a safe cage, nagging the user before every `ls`, `pytest`, or `git diff` pushes developers straight to `--yolo`.

---

## 2. Why This Matters in a Real Agent Harness

Counterintuitively, **stronger sandboxing makes an agent faster and more autonomous.** In a typical 20-step debug loop (run tests, edit files, lint, run a repro script, re-test), unsandboxed execution forces constant human confirmation. Locking writes to a git-tracked workspace and `/tmp` with network disabled shrinks the **blast radius** to one `git checkout -- .`, letting the harness auto-run builds, linters, and tests smoothly while saving prompts for boundary-crossing actions (`git push`, external APIs, dependency installs).

---

## 3. The Big Picture (Defense-in-Depth Architecture)

Great harnesses stack independent barriers so a failure in one layer is caught by the next:

```mermaid
flowchart TD
    LLM["LLM Output (Untrusted Decision)"] --> Policy["Layer 1: Harness Policy & Command Approval (Ch. 23)"]
    Policy --> Env["Layer 2: Secret Scrubbing & Path Guards (Ch. 22 & 25)"]
    Env --> Sandbox{"Layer 3: Isolation Boundary (This Chapter)"}
    Sandbox -->|"Fastest (~5-20ms)"| OSSandbox["OS Sandbox (macOS Seatbelt / Linux bwrap + Landlock + seccomp)"]
    Sandbox -->|"Balanced (~150-800ms)"| Container["Container / Userspace Kernel (Docker / Podman / gVisor)"]
    Sandbox -->|"Strongest (~150-500ms)"| MicroVM["Hardware MicroVM (Firecracker / Kata / Apple Virtualization)"]
    OSSandbox --> Host["Host OS Kernel & Hardware"]
    Container --> Host
    MicroVM --> Hypervisor["CPU Virtualization Hypervisor"]
    Hypervisor --> Host
```

Everything above the Sandbox node is software trying to make smart decisions; the Sandbox node and below are deterministic enforcement backed by the kernel or CPU hardware.

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Why "Asking the LLM Politely" Is Not Security

Writing `NEVER delete files outside workspace / NEVER read ~/.ssh / NEVER run curl` in your system prompt fails as a security boundary for three reasons:
1. **No hard instruction/data wall:** System prompts, user prompts, and untrusted repo files share one token stream.
2. **Mundane errors & hidden build scripts:** Even with zero attackers, models miscalculate `../../../` paths or run `make clean` / `npm install` scripts whose side effects the model never saw.
3. **Probabilistic vs. deterministic:** A 99.9% obedient model across tens of thousands of team tool calls per week still guarantees breaches.

> **Golden Rule of Harness Security:** Prompts provide guidance and ergonomics; **only deterministic code outside the model and kernel/hardware enforcement beneath the process count as security.**

### 4.2 The Isolation Spectrum: Process → OS Sandbox → Container → MicroVM

| Isolation Layer | Mechanism | Shared Kernel? | Typical Startup | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **Plain Subprocess (`exec` / `PTY`)** | Same user permissions; only `cwd` and `env` differ. | Yes (no wall) | ~1–5 ms | Never sufficient alone for untrusted commands. |
| **OS Sandbox (Seatbelt, `bwrap`, Landlock + `seccomp`)** | Kernel restricts syscalls, paths, and sockets per child tree. | Yes (host kernel) | ~5–30 ms | Local CLI agents needing instant startup + host toolchains (`node`, `python`, `cargo`). |
| **Standard Containers (Docker / Podman)** | Separate Linux rootfs + **namespaces** + **cgroups**. | Yes (Linux host; VM on macOS) | ~150–800 ms | Reproducible dev environments & CI; still vulnerable to shared-kernel bugs. |
| **Userspace Kernel (gVisor `runsc`)** | Intercepts syscalls in a Go userspace kernel (`sentry`) before the host kernel. | Intercepted | ~150–400 ms | Multi-tenant cloud sandboxes needing high density + low kernel attack surface. |
| **Hardware MicroVMs (Firecracker, Kata, Apple Virtualization)** | CPU virtualization (KVM / Apple Silicon) runs a **dedicated guest kernel**. | **No** | ~125–500 ms | Cloud coding agents (E2B, Modal, Fly.io Sprites), untrusted repos, local macOS microVMs. |

Three core terms:
- **Namespace (Linux):** Gives a process its own private view of mounts, network interfaces (e.g., `lo` only), or PIDs (PID 1 cannot see or kill host processes).
- **cgroup (Control Group):** Caps CPU, RAM, and process count (`pids.max`) to stop fork bombs and memory leaks.
- **Hypervisor / MicroVM:** Uses CPU virtualization (Intel VT-x, AMD-V, Apple Silicon) to run a stripped guest kernel (no virtual USB/audio/BIOS), booting in milliseconds instead of 30 seconds.

### 4.3 macOS Seatbelt (`sandbox-exec` and SBPL Profiles)

macOS lacks native Linux namespaces without a VM, so local harnesses use **Seatbelt** (Apple's Mandatory Access Control / TrustedBSD framework) via `/usr/bin/sandbox-exec -f /tmp/agent-profile.sb -- pytest tests/`. Policies use **SBPL (Sandbox Profile Language)** evaluated in the kernel on every syscall:

```scheme
(version 1)
(deny default)                          ; Strict baseline: deny unless allowed
(allow process-exec)
(allow process-fork)
(allow signal (target self))
(allow sysctl-read)
(allow mach-lookup)                     ; Needed by macOS system libs (can narrow further)

(allow file-read*)                      ; Allow toolchains/workspace, carve out secrets
(deny file-read*
    (subpath "/Users/alice/.ssh")
    (subpath "/Users/alice/.aws")
    (subpath "/Users/alice/.gnupg")
    (subpath "/Users/alice/Library/Keychains"))

(allow file-write*                      ; Write ONLY to workspace, scratch tmp, /dev/null
    (subpath "/Users/alice/projects/my-app")
    (subpath "/private/tmp/agent-scratch-9f2a")
    (literal "/dev/null"))

(deny file-write*                       ; Lock workspace control files against persistence!
    (subpath "/Users/alice/projects/my-app/.git/hooks")
    (subpath "/Users/alice/projects/my-app/.agent"))

;; No (allow network*) => offline by default; optionally permit one local proxy port:
(allow network-outbound (remote ip "localhost:41920"))
```

**Four critical Seatbelt caveats:**
1. **Deprecated label:** `man sandbox-exec` warns it is deprecated in favor of signed App Sandbox entitlements, yet macOS daemons and major CLI agents rely on it because no other zero-VM CLI API exists (while tracking Apple Virtualization/Containerization long-term).
2. **Canonical symlinks:** On macOS, `/tmp` → `/private/tmp` and `/var` → `/private/var`. Seatbelt checks **resolved kernel paths**, so always run `realpath()` before injecting paths or writes fail with `EPERM`.
3. **Rule precedence & `file-read-metadata`:** Specific/later rules can override broad ones; test read-deny profiles carefully so `stat()` (`file-read-metadata`) on parent directories like `/Users/alice` still allows traversing into the workspace.
4. **No mount remapping:** Unlike `bwrap`, Seatbelt filters syscalls against the real host tree rather than hiding `~/.ssh` in a private mount or PID namespace.

### 4.4 Linux Bubblewrap (`bwrap`), Landlock LSM, and `seccomp-bpf`

Linux enables unprivileged sandboxing (no `root` or `sudo`) by layering three primitives:

1. **Bubblewrap (`bwrap`):** Created for Flatpak, `bwrap` builds a fresh virtual mount/PID/IPC/network namespace in ~10 ms:

```bash
bwrap \
  --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 \
  --ro-bind /bin /bin --ro-bind /etc /etc \
  --dev /dev --proc /proc --tmpfs /tmp \
  --bind /home/alice/projects/my-app /workspace \
  --ro-bind /home/alice/projects/my-app/.git/hooks /workspace/.git/hooks \
  --chdir /workspace --unshare-all --die-with-parent --new-session \
  -- pytest tests/
```

System binaries are strictly read-only; `~/.ssh` and `~/.aws` are never mounted at all; `.git/hooks` is overlaid read-only; `--tmpfs /tmp` vanishes on exit; `--unshare-all` (omitting `--share-net`) cuts off networking; `--die-with-parent` prevents orphans; `--new-session` blocks `TIOCSTI` terminal keystroke injection.

2. **Landlock LSM:** Built into mainline Linux (5.13+), Landlock lets any unprivileged process lock itself down (irreversibly when paired with `PR_SET_NO_NEW_PRIVS`), working even on hosts where Ubuntu AppArmor disables unprivileged user namespaces. Production harnesses query the kernel ABI at runtime and enable every supported rule:

| Landlock ABI | Min Kernel | Capabilities |
| :--- | :--- | :--- |
| **ABI v1** | Linux 5.13 | Core filesystem access (`read`, `write`, `execute`, dir ops) via `LANDLOCK_RULE_PATH_BENEATH`. |
| **ABI v2** | Linux 5.19 | Cross-directory renaming/referring (`LANDLOCK_ACCESS_FS_REFER`). |
| **ABI v3** | Linux 6.2 | File truncation (`LANDLOCK_ACCESS_FS_TRUNCATE`), preventing zeroing read-only files. |
| **ABI v4** | Linux 6.7 | **TCP Network Rules:** `LANDLOCK_ACCESS_NET_BIND_TCP` and `LANDLOCK_ACCESS_NET_CONNECT_TCP`. |
| **ABI v5** | Linux 6.10 | Device `ioctl()` controls (`LANDLOCK_ACCESS_FS_IOCTL_DEV`). |
| **ABI v6** | Linux 6.12 | **IPC Scoping:** Blocks external signals & abstract Unix sockets (`LANDLOCK_SCOPE_SIGNAL`, `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET`). |

3. **`seccomp-bpf`:** Attaches a kernel-verified filter over Linux's 400+ syscalls to block exotic/high-risk calls (`ptrace`, `kexec_load`, `mount`, `bpf`, raw `socket(AF_INET, ...)` / `AF_PACKET`), e.g., blocking network sockets on pre-6.7 kernels lacking Landlock ABI v4.

> **How they stack:** **`bwrap`** reshapes what the process can see (mounts, PIDs, NICs); **Landlock** enforces immutable path and TCP rules without user namespaces; **`seccomp-bpf`** blocks dangerous syscalls altogether.

### 4.5 Containers, Userspace Kernels, and Hardware MicroVMs

Use heavier boundaries for **multi-tenant cloud agents**, **unattended YOLO runs on untrusted repos**, or **reproducible multi-service toolchains** (Postgres, Go, Rust):

| Technology | Mechanism | Startup | Isolation | Sweet Spot / Trade-Off |
| :--- | :--- | :--- | :--- | :--- |
| **Docker / Podman (OCI)** | Namespaces + cgroups + seccomp + AppArmor/SELinux. | ~150–800 ms | Medium (shared kernel) | Easy local/CI packaging (`docker run --rm --network=none`), weaker against kernel zero-days. |
| **gVisor (`runsc`)** | Userspace Go kernel (`sentry`) intercepts container syscalls. | ~150–400 ms | High | Drop-in Docker/K8s runtime (`--runtime=runsc`); slightly slower on heavy I/O (`npm install`). |
| **Firecracker / Kata** | Stripped guest Linux kernel in KVM hardware microVM. | ~125–300 ms (~20 ms snapshot) | **Very High** | Cloud agent gold standard (E2B, Modal, Fly.io Sprites); requires KVM. |
| **Apple Containerization / Virtualization** | Lightweight Linux microVMs from OCI images on Apple Silicon (no monolithic Docker Desktop VM). | ~300 ms–1 s | **Very High** | Local macOS unattended runs detached from host files. |

**The Snapshot Trick:** Cloud platforms achieve ~50–150 ms microVM starts by booting once, installing toolchains, pausing the VM, and saving RAM + CPU register state to disk. Each new sandbox memory-maps that snapshot via copy-on-write pages and resumes instantly.

---

## 5. How Real Harnesses Do It

- **Claude Code & `@anthropic-ai/sandbox-runtime` (`srt`):** Uses macOS **Seatbelt** and Linux/WSL2 **Bubblewrap**, restricting writes to cwd/temp, blocking sensitive reads, and denying direct network except through a local HTTP/SOCKS5 domain-filtering proxy (Ch. 22).
- **OpenAI Codex CLI:** Exposes `--sandbox` (`read-only`, `workspace-write`, `danger-full-access`) backed by macOS Seatbelt, Linux **Landlock + Bubblewrap + `seccomp-bpf`**, and native Windows token/container isolation, explicitly keeping `.git/hooks` and `.codex/` read-only even in `workspace-write`.
- **Gemini CLI:** Supports pluggable backends (`-s` / `GEMINI_SANDBOX`): macOS Seatbelt (`permissive` to `restrictive`, `-open` vs. `-proxied`), Docker/Podman mounting only the active workspace, and hardened runtimes like `runsc` (gVisor).
- **Cloud Platforms (E2B, Modal, Fly.io Sprites, Copilot Workspace / SWE-agent) & Local macOS MicroVMs (Apple Containerization, HakoVM):** Run untrusted code inside disposable Firecracker, gVisor/Kata, or Apple Silicon microVMs with snapshot resets.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Leaving `.git/` & harness configs writable** | Compromised agent plants `.git/hooks/pre-commit` or edits `.claude`/`.codex`/`.gemini`/`.vscode/tasks.json`, escaping when the human runs `git commit`. | Overlay `.git/hooks`, `.git/config`, and harness/IDE config dirs **read-only** inside writable workspaces. |
| **Unresolved macOS symlinks in SBPL** | Passing `/tmp/...` or `/var/folders/...` breaks Seatbelt (`EPERM`) because the kernel checks `/private/...`. | Canonicalize every rule path with `os.path.realpath()`. |
| **Fail-open on missing sandbox binary** | `if shutil.which("bwrap"): ... else: run_directly()` silently runs unsandboxed on fresh Linux boxes. | **Always fail closed:** refuse to execute and tell the user how to install `bwrap` or opt out explicitly. |
| **Mounting `/var/run/docker.sock`** | Exposes host Docker daemon, equivalent to **full host root access**. | Never mount host `docker.sock`; use rootless Docker-in-Docker inside a microVM. |
| **No CPU/RAM/PID/disk limits** | Fork bombs or 50 GB logs freeze the laptop despite path isolation. | Combine timeouts with `RLIMIT_AS` / `RLIMIT_NPROC` (or cgroups `memory.max`, `pids.max`) and disk quotas. |
| **Sandboxing shell only** | Built-in `write_file` or local `stdio` MCP servers run unsandboxed in the parent process. | Sandbox the whole agent/MCP tree or enforce matching deterministic path guards in every tool (Ch. 22). |

---

## 7. Build It Yourself: Mini-Lab — A Cross-Platform OS Sandbox Runner

This compact Python runner wraps shell commands in macOS **Seatbelt** or Linux **Bubblewrap**, canonicalizing every path, locking workspace control files read-only, scrubbing environment variables, and **failing closed** if the sandbox primitive is unavailable.

```python
"""Minimal cross-platform OS sandbox runner (macOS Seatbelt + Linux Bubblewrap)."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class SandboxConfig:
    workspace: Path
    allow_network: bool = False
    timeout_seconds: int = 60
    readonly_workspace_subpaths: tuple[str, ...] = (".git/hooks", ".git/config", ".agent")
    denied_home_subpaths: tuple[str, ...] = (".ssh", ".aws", ".gnupg", ".config/gcloud", "Library/Keychains")
    env_allowlist: tuple[str, ...] = ("PATH", "LANG", "LC_ALL", "TERM", "HOME")


def _sbpl_escape(path_str: str) -> str:
    return path_str.replace("\\", "\\\\").replace('"', '\\"')


def build_macos_sbpl(cfg: SandboxConfig, scratch_dir: Path) -> str:
    ws = os.path.realpath(cfg.workspace)
    scratch = os.path.realpath(scratch_dir)
    home = os.path.realpath(Path.home())

    lines = [
        "(version 1)", "(deny default)",
        "(allow process-exec)", "(allow process-fork)",
        "(allow signal (target self))", "(allow sysctl-read)", "(allow mach-lookup)",
        "(allow file-read*)",
    ]
    for rel in cfg.denied_home_subpaths:
        target = os.path.realpath(os.path.join(home, rel))
        lines.append(f'(deny file-read* (subpath "{_sbpl_escape(target)}"))')

    lines.extend([
        f'(allow file-write* (subpath "{_sbpl_escape(ws)}"))',
        f'(allow file-write* (subpath "{_sbpl_escape(scratch)}"))',
        '(allow file-write* (literal "/dev/null"))',
    ])
    for rel in cfg.readonly_workspace_subpaths:
        protected = os.path.realpath(os.path.join(ws, rel))
        lines.append(f'(deny file-write* (subpath "{_sbpl_escape(protected)}"))')

    if cfg.allow_network:
        lines.append("(allow network*)")
    return "\n".join(lines) + "\n"


def build_linux_bwrap_cmd(cfg: SandboxConfig, command: list[str]) -> list[str]:
    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise RuntimeError("Fail-closed: 'bwrap' (bubblewrap) is required for Linux sandboxing.")

    ws = os.path.realpath(cfg.workspace)
    args = [bwrap, "--unshare-all", "--die-with-parent", "--new-session", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    if cfg.allow_network:
        args.append("--share-net")
    for sys_dir in ("/usr", "/bin", "/lib", "/lib64", "/etc"):
        if os.path.exists(sys_dir):
            args.extend(["--ro-bind", sys_dir, sys_dir])

    args.extend(["--bind", ws, ws, "--chdir", ws])
    for rel in cfg.readonly_workspace_subpaths:
        protected = os.path.join(ws, rel)
        if os.path.exists(protected):
            args.extend(["--ro-bind", protected, protected])
    return [*args, "--", *command]


def run_sandboxed(cfg: SandboxConfig, command: list[str]) -> subprocess.CompletedProcess[str]:
    system = platform.system()
    clean_env = {k: os.environ[k] for k in cfg.env_allowlist if k in os.environ}
    clean_env.update({"CI": "true", "PAGER": "cat"})

    with tempfile.TemporaryDirectory(prefix="agent-scratch-") as scratch:
        clean_env["TMPDIR"] = scratch
        if system == "Darwin":
            if not os.path.exists("/usr/bin/sandbox-exec"):
                raise RuntimeError("Fail-closed: /usr/bin/sandbox-exec not found.")
            profile_path = Path(scratch) / "profile.sb"
            profile_path.write_text(build_macos_sbpl(cfg, Path(scratch)), encoding="utf-8")
            wrapped = ["/usr/bin/sandbox-exec", "-f", str(profile_path), "--", *command]
            cwd: str | None = os.path.realpath(cfg.workspace)
        elif system == "Linux":
            wrapped, cwd = build_linux_bwrap_cmd(cfg, command), None
        else:
            raise RuntimeError(f"Fail-closed: No native OS sandbox configured for '{system}'. Use a container or microVM.")

        return subprocess.run(
            wrapped, cwd=cwd, env=clean_env, capture_output=True,
            text=True, timeout=cfg.timeout_seconds, check=False,
        )


if __name__ == "__main__":
    config = SandboxConfig(workspace=Path.cwd(), allow_network=False)
    print("ls exit:", run_sandboxed(config, ["ls", "-la"]).returncode)
    blocked = run_sandboxed(config, ["touch", str(Path.home() / ".agent_escape_test")])
    print("outside write exit:", blocked.returncode, "| stderr:", blocked.stderr.strip())
```

---

## 8. Key Takeaways & Quick Self-Check

- **Prompt rules are advice; kernel and hardware enforcement are security.** Never rely on telling an LLM to behave.
- **OS sandboxing unlocks speed and autonomy:** Shrinking the blast radius to one git-revertible workspace lets your harness auto-run routine builds and tests without approval fatigue.
- **Match boundary to workload:** **Seatbelt (macOS)** and **Bubblewrap / Landlock + `seccomp-bpf` (Linux)** give instant local speed; **gVisor**, **Firecracker**, and **Apple Virtualization microVMs** isolate multi-tenant cloud or unattended untrusted runs.
- **Fail closed and lock control files:** Keep `.git/hooks`, `.git/config`, and harness configs read-only inside writable workspaces, and canonicalize every path with `realpath()`.

### Quick Self-Check

1. **Why is "Don't touch `~/.ssh`" in a system prompt insufficient even if you trust your user completely?**
   <details>
   <summary>Show Answer</summary>
   Two reasons: first, the agent processes untrusted external content (cloned repos, issue comments, web pages, third-party dependencies) that can contain indirect prompt injections or malicious build/test scripts (`npm test`, `pytest`). Second, even with zero malicious actors, LLMs make honest mistakes (wrong relative paths, unexpanded shell variables, buggy cleanup commands). Only kernel-enforced sandboxing deterministically prevents out-of-bounds operations.
   </details>

2. **Why do harnesses like Codex CLI explicitly mark `.git/hooks` read-only even when the rest of the workspace is writable?**
   <details>
   <summary>Show Answer</summary>
   Because `.git/hooks` contains executable scripts (like `pre-commit` or `post-checkout`) that Git runs automatically. If a sandboxed agent modifies `.git/hooks/pre-commit`, that script will later execute **outside** the sandbox with the user's full host privileges the next time the developer runs `git commit` in their normal terminal, turning a sandboxed write into a sandbox escape.
   </details>

3. **What is the practical difference between Bubblewrap (`bwrap`) and Landlock on Linux?**
   <details>
   <summary>Show Answer</summary>
   Bubblewrap uses unprivileged Linux **namespaces** (mount, PID, network, IPC) to construct an isolated virtual view of the machine: sensitive directories like `~/.ssh` are never even mounted into the sandbox. **Landlock** is an unprivileged **Linux Security Module (LSM)** that attaches immutable path-hierarchy and (since ABI v4 / Linux 6.7) TCP port rules directly inside the kernel without needing user namespaces. Combining Landlock + `seccomp-bpf` works even on Linux hosts where unprivileged user namespaces are restricted, and stacking them with `bwrap` provides strong defense in depth.
   </details>

4. **Why do cloud coding-agent platforms (like E2B or Modal) prefer Firecracker microVMs over standard Docker containers, and how do they keep startup fast?**
   <details>
   <summary>Show Answer</summary>
   Standard Docker containers share the host Linux kernel, meaning a single kernel vulnerability could allow an untrusted agent to break out and compromise other tenants on the same server. Firecracker microVMs use CPU hardware virtualization (KVM) to give every sandbox its own dedicated guest kernel. They keep startup fast (~50–150 ms) by stripping unneeded virtual hardware and restoring from pre-warmed **memory snapshots** instead of cold-booting from scratch.
   </details>

---

[← 20. Browser Automation Integration](../03-tools-and-workspace-interaction/20-browser-automation-integration.md) | [Table of Contents](../README.md) | [22. Filesystem & Network Isolation →](./22-filesystem-and-network-isolation.md)
