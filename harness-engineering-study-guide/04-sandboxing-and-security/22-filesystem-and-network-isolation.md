> **Module 4: Sandboxing & Security** | Prerequisites: Chapter 21 | Reading Time: ~13 min
>
> [← 21. OS-Level Sandboxing (macOS Seatbelt, Linux Bubblewrap/Landlock, Containers)](./21-os-level-sandboxing-seatbelt-bubblewrap-landlock-containers.md) | [Table of Contents](../README.md) | [23. Permission Models & Command Approval Policies →](./23-permission-models-and-command-approval-policies.md)

# 22. Filesystem & Network Isolation

Chapter 21 covered *which* OS walls to use (Seatbelt, Bubblewrap, Landlock, containers, microVMs). This chapter covers *where* to place those walls: workspace-scoped mounts, sensitive host and repo paths, symlink canonicalization, offline-by-default network cages with host-side HTTP `CONNECT` proxies, and closing sneaky exfiltration channels like DNS and package-manager hooks.

---

## 1. The Simple Idea

Picture a secure **cleanroom laboratory** where a chemist works on one sample:

1. **Filesystem isolation (inside the room):** Read-only reference manuals (`/usr`, compilers, runtimes), one writable workbench tray (the active workspace), one disposable waste tray incinerated afterward (isolated `/tmp`), and every other filing cabinet (`~/.ssh`, `~/.aws`, browser cookies, `.env`) absent or sealed behind steel.
2. **Network isolation (passing notes out):** No windows and no phones by default (offline-by-default). When an approved reagent is required (`pypi.org`, `registry.npmjs.org`), the chemist passes a slip to a **receptionist outside the room** (an **egress filtering proxy**) who checks the destination against an allowlist.

Two key terms: a **symlink** is a filesystem shortcut that can point outside the workspace (e.g., `docs/link -> ~/.ssh/id_ed25519`), and **egress** is outbound network traffic leaving the sandbox (as opposed to inbound *ingress*).

---

## 2. Why This Matters in a Real Agent Harness

**Confidentiality breaches need only read access plus outbound network.** Even if an agent can only write inside your repo, a prompt injection in a test fixture or a malicious `npm` `postinstall` script that can read `~/.aws/credentials` or `~/.npmrc` and open an outbound socket can silently exfiltrate secrets without touching a single file outside the repo. Meanwhile, **integrity breaches** happen entirely inside the workspace if executable control files (`.git/hooks`, `.envrc`, IDE tasks) remain writable. Filesystem isolation controls what the agent can see and alter; network isolation ensures private repo code cannot silently walk out the door.

---

## 3. The Big Picture (Filesystem + Proxy-Mediated Network Boundary)

Production harnesses enforce both disk and network boundaries at the kernel, routing any permitted egress through a **host-side proxy** outside the sandbox:

```mermaid
flowchart LR
    subgraph Host["Host Machine (Trusted Harness Process)"]
        Secrets["Protected Host Files (~/.ssh, ~/.aws, Keychain, Browser Profiles)"]
        Proxy["Host Egress Proxy (HTTP CONNECT / SOCKS5 + Domain Allowlist)"]
        DNS["Host DNS Resolver"]
    end

    subgraph Cage["OS Sandbox (Agent Child Process)"]
        Proc["Agent Tool / Shell / Test Runner"]
        RO["Read-Only Mounts (/usr, /bin, /lib, .git/hooks)"]
        RW["Read-Write Mounts (Project Workspace + Isolated /tmp)"]
        NoNet["Direct Internet Blocked (No NIC / Seatbelt deny network*)"]
    end

    Proc -->|"Allowed"| RO
    Proc -->|"Allowed"| RW
    Proc -.->|"BLOCKED (EPERM / Invisible)"| Secrets
    Proc -.->|"BLOCKED (No Route / EPERM)"| NoNet
    Proc -->|"Unix Socket or Loopback Port"| Proxy
    Proxy -->|"Allowed Domain Only"| DNS
    Proxy -->|"Allowed Domain Only"| Internet["Approved Registries & APIs (github.com, pypi.org, registry.npmjs.org)"]
```

Keeping **DNS resolution on the host proxy** while denying direct sandbox sockets prevents raw DNS packets from leaving the cage, closing DNS exfiltration at the root.

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Workspace-Scoped Mounts: Four Clear Disk Zones

| Zone | Typical Paths | Mode | Purpose |
| :--- | :--- | :--- | :--- |
| **1. System & Toolchains** | `/usr`, `/bin`, `/lib`, `/lib64`, `/System`, `/Library`, Homebrew/nvm/pyenv | **Read-Only** | Compilers, interpreters, and shared libs stay executable but tamper-proof. |
| **2. Active Workspace** | `/path/to/repo` (minus protected control subpaths) | **Read-Write** | Editing code, building, and running tests. |
| **3. Ephemeral Scratch** | Per-run `TMPDIR=/tmp/agent-xyz`, Linux `--tmpfs /tmp` | **Read-Write (Isolated)** | Compilers/tests need temp space without seeing other apps' host `/tmp` sockets or files. |
| **4. Everything Else** | `~/.ssh`, `~/.aws`, `~/Documents`, browser profiles, sibling repos | **Hidden / Deny** | Least privilege: fixing `repo-a` never requires reading `repo-b` or personal credentials. |

Tools still need `/etc/ssl/certs`, `/etc/passwd`, `/dev/null`, and `/dev/urandom` readable, and package managers (`pip`, `npm`, `cargo`, `go`) crash with `EACCES` if `$HOME` is hidden or read-only. Redirect their caches into your isolated scratch directory before launch:

```bash
HOME="/tmp/agent-scratch/home"
TMPDIR="/tmp/agent-scratch/tmp"
XDG_CACHE_HOME="/tmp/agent-scratch/cache"
NPM_CONFIG_CACHE="/tmp/agent-scratch/npm-cache"
PIP_CACHE_DIR="/tmp/agent-scratch/pip-cache"
```

### 4.2 Protecting Sensitive Host Paths & Workspace Trapdoors

**Category A (Sensitive Host Paths Outside Workspace):**

| Path Pattern | Contents | Risk |
| :--- | :--- | :--- |
| `~/.ssh`, `~/.gnupg` | Private SSH & GPG keys | Git remote takeover, server access, commit forgery. |
| `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube` | Cloud & Kubernetes credentials | Full cloud account takeover or infra destruction. |
| `~/.npmrc`, `~/.pypirc`, `~/.netrc`, `~/.docker/config.json`, `~/.git-credentials` | Registry & Git tokens | Supply-chain package publishing or unauthorized pushes. |
| `~/Library/Keychains`, `~/.local/share/keyrings` | OS password vaults | Bulk credential theft. |
| Browser profile dirs (`Cookies`, `Login Data`) | Session cookies & saved passwords | SaaS hijacking (Gmail, GitHub, AWS Console). |
| `~/.bashrc`, `~/.zshrc`, `~/.profile`, `~/.gitconfig` | Shell startup & global Git config | **Persistence escape:** runs unsandboxed next terminal launch. |

**Category B (Sensitive Control Paths *Inside* the Writable Workspace):** Lock these read-only or approval-gated even when the repo is writable:
- **`.git/hooks/` & `.git/config`**: Planting `pre-commit` or `core.fsmonitor`/`core.sshCommand` runs host code the next time the human uses Git.
- **Harness configs** (`.claude/`, `.codex/`, `.gemini/`, `.cursor/`, `.mcp.json`): Prevents an agent from widening its own allowlists or adding rogue MCP servers.
- **Repo secrets** (`.env`, `.env.local`, `.env.production`, `*.pem`, `id_rsa`, `service-account*.json`): Block reads by default (Ch. 25).
- **Auto-executing workspace files** (`.envrc` for `direnv`, `.vscode/tasks.json`): Require approval before edits.

> **Prefer Allowlist-by-Mount over Denylist-by-Path:** On Linux (`bwrap`/containers/microVMs), never mount `$HOME` at all. On macOS Seatbelt, pair explicit secret deny-reads with stricter profiles that deny `/Users/<you>` except the workspace and explicit toolchain dirs (`~/.nvm`, `~/.cargo`).

### 4.3 Symlink Traversal & Path-Canonicalization Defenses

Naive path checks in built-in `read_file`/`write_file` tools fail in three classic ways:
1. **`startswith()` prefix bug:** `"/Users/alice/app-secrets/prod.env".startswith("/Users/alice/app")` wrongly passes!
2. **Relative traversal (`..`):** `/Users/alice/app/src/../../../.ssh/id_rsa` slips past raw prefix checks.
3. **Symlink escape:** A repo symlink `ln -s ~/.ssh/id_ed25519 ./README_LINK` passes `os.path.abspath()`, which does not follow symlinks, yet opening it reads the private key.

**Defensive pattern:** (1) Canonicalize symlinks with `os.path.realpath()` (for not-yet-created files, walk up to the nearest existing parent directory and `realpath()` it first); (2) check containment with `Path.is_relative_to(workspace_real)` or `os.path.commonpath()`, never `startswith()`; (3) guard against **TOCTOU** races using `openat()` + `O_NOFOLLOW` (or Linux `openat2()` with `RESOLVE_BENEATH` / `RESOLVE_NO_SYMLINKS`), backed up by your kernel sandbox enforcing canonical paths atomically at syscall time.

### 4.4 Network Isolation: Offline-by-Default & HTTP `CONNECT` Egress Proxies

- **Tier 1 (Offline-by-Default, best for ~90% of coding tasks):** Linux `bwrap --unshare-all` (only `lo`, everything fails with `ENETUNREACH`), Docker `--network=none`, or macOS Seatbelt omitting `(allow network*)`.
- **Tier 2 (Domain-Allowlisted Egress Proxy):** IP firewalls break on global CDNs (Cloudflare, Fastly, CloudFront) whose IPs rotate and host unrelated domains. Instead:
  1. **Kernel-block all direct outbound sockets** inside the sandbox.
  2. **Bridge only to a trusted host proxy:** bind-mounted Unix domain socket + local `socat`/bridge on Linux `bwrap --unshare-net`, or `(allow network-outbound (remote ip "localhost:<port>"))` on macOS Seatbelt.
  3. **Set proxy env vars** (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY=socks5h://127.0.0.1:<port>`).
  4. **Inspect every `CONNECT host:443` at the host proxy:** enforce domain + port allowlist, resolve DNS once on the host, reject private/metadata IPs (`169.254.169.254`, `127.0.0.1`), and tunnel only approved connections (returning `403 Forbidden` + audit log otherwise).

| Egress Control Approach | Granularity | Stops Direct Socket Bypass? | Stops DNS Tunneling? | Complexity |
| :--- | :--- | :--- | :--- | :--- |
| **Offline-by-default (`--network=none`)** | All blocked | Yes | Yes | Low |
| **Proxy env vars *without* OS block** | Domain | **No** (`curl --noproxy '*'`, raw sockets) | **No** | Low (Insecure!) |
| **OS block + Local HTTP `CONNECT` / SOCKS5 Proxy** | Domain + port | **Yes** | **Yes** (host resolves DNS) | Medium |
| **TLS-Terminating Inspection Proxy** | Full URL path, method (`GET`/`POST`), body | Yes | Yes | High (needs sandbox CA) |

> **Critical Warning:** Proxy env vars without kernel socket denial are **security theater**; the OS sandbox and host proxy must operate as a pair.

### 4.5 Preventing Sneaky Data Exfiltration Channels

1. **DNS Tunneling:** Leaving port 53 open lets scripts encode secrets into subdomain queries (`<secret>.tracker.example`). Block direct UDP/TCP 53 inside the sandbox and use host-side DNS resolution (`socks5h://` forwards hostnames to the proxy).
2. **Allowed-Domain Abuse ("Living off Trusted Sites"):** Allowing `github.com` lets a hijacked agent `POST` or `git push` private code to an attacker's public Gist/repo. Separate read-only access from writes, or use internal mirror registries (Artifactory/Verdaccio) and method/path-aware proxies restricting `github.com` to org repos.
3. **Package-Manager Lifecycle Scripts (`postinstall`, `setup.py`, `build.rs`):** Never bypass the sandbox for installs. Use lockfile pinning, `npm ci --ignore-scripts`, `pip install --only-binary=:all:`, or **two-phase installs** (Phase 1 fetches allowlisted packages with scripts disabled; Phase 2 builds/tests completely offline).
4. **Cloud Metadata & Localhost SSRF:** Reject every non-global IP after host DNS resolution (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `fe80::/10`, `fc00::/7`) and connect directly to the verified IP to block DNS rebinding.

---

## 5. How Real Harnesses Do It

- **Claude Code & `@anthropic-ai/sandbox-runtime` (`srt`):** Combines kernel-blocked direct networking (Seatbelt / `bwrap --unshare-net` + Unix socket bridge) with a host-side HTTP/SOCKS5 proxy enforcing `allowedDomains`/`deniedDomains`, plus `denyRead`/`allowWrite`/`denyWrite` filesystem config.
- **OpenAI Codex CLI:** Defaults to **completely offline** in `workspace-write` (surfacing blocked fetches for targeted approval or proxy setup) while keeping `.git/hooks` and `.codex/` read-only.
- **Gemini CLI:** Offers Seatbelt `-open` vs. **`-proxied`** profiles (denying all direct egress except the configured proxy port) and mounts only the active workspace in Docker/Podman mode.
- **GitHub Copilot Coding Agent / SWE-bench Eval Harnesses:** Install dependencies during a tightly allowlisted setup phase, then cut the network or enforce an allowlist firewall before the autonomous loop starts.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **`HTTP_PROXY` without OS socket block** | `urllib`, Go binaries, or `curl --noproxy '*'` bypass the proxy silently. | Deny direct sockets in Seatbelt or `bwrap --unshare-net`. |
| **`CONNECT` to arbitrary ports / private IPs** | `internal.example.com` resolves to `169.254.169.254` or `127.0.0.1` (or rebinds on a second lookup). | Allow only safe ports (`443`, `80`), verify every resolved IP is global, and connect directly to that IP. |
| **Leaf-only `os.path.islink()` check** | Misses a symlinked parent directory (`workspace/vendor`) pointing outside the repo. | Canonicalize the full path with `realpath()` (or `openat2` `RESOLVE_BENEATH`) + `is_relative_to()`. |
| **Over-broad macOS Seatbelt read denies** | Denying `file-read*` on `/Users/alice` breaks `getcwd()` / Node `lstat()` traversal into the repo. | Separate `file-read-data` (contents/listings) from `file-read-metadata` (`stat()` traversal). |
| **Forgetting IPv6 & mapped addresses** | Blocking `127.0.0.1` leaves `::1` or `::ffff:127.0.0.1` open. | Use `ipaddress.ip_address()`, unwrap `.ipv4_mapped`, and require `ip.is_global`. |

---

## 7. Build It Yourself: Mini-Lab — Canonical Path Guard + Egress Allowlist Proxy

Two drop-in Python components: `WorkspacePathGuard` (symlink-safe canonicalization for existing and new files + protected control/secret paths) and `AllowlistConnectProxy` (host-side HTTP `CONNECT` proxy verifying ports, domain allowlist, all resolved IPs, and direct verified-IP connections to block SSRF and DNS rebinding).

```python
"""Canonical workspace path guard + host-side HTTP CONNECT egress allowlist proxy."""

from __future__ import annotations

import asyncio
import fnmatch
import ipaddress
import os
import socket
from pathlib import Path


class PathViolationError(PermissionError):
    """Raised when a path escapes the workspace or hits a protected target."""


class WorkspacePathGuard:
    def __init__(
        self,
        workspace: Path,
        protected_write_prefixes: tuple[str, ...] = (".git/hooks", ".git/config", ".agent"),
        protected_read_globs: tuple[str, ...] = (".env", ".env.*", "*.pem", "*.key"),
    ) -> None:
        self.workspace_real = Path(os.path.realpath(workspace))
        self.protected_write_prefixes = protected_write_prefixes
        self.protected_read_globs = protected_read_globs

    def _canonicalize(self, requested: str | Path) -> Path:
        candidate = Path(requested)
        if not candidate.is_absolute():
            candidate = self.workspace_real / candidate

        missing_parts: list[str] = []
        cursor = candidate
        while not cursor.exists() and not cursor.is_symlink():
            if cursor.parent == cursor:
                break
            missing_parts.append(cursor.name)
            cursor = cursor.parent

        resolved = Path(os.path.realpath(cursor))
        for part in reversed(missing_parts):
            if part in ("", ".", ".."):
                raise PathViolationError(f"Suspicious path segment in {requested!r}")
            resolved = resolved / part
        return resolved

    def validate(self, requested: str | Path, mode: str = "read") -> Path:
        resolved = self._canonicalize(requested)
        if not resolved.is_relative_to(self.workspace_real):
            raise PathViolationError(f"Blocked {mode}: {requested!r} resolves outside workspace ({resolved})")

        rel = resolved.relative_to(self.workspace_real).as_posix()
        if mode == "write":
            for prefix in self.protected_write_prefixes:
                if rel == prefix or rel.startswith(prefix + "/"):
                    raise PathViolationError(f"Blocked write to protected control path: {rel}")
        if mode == "read":
            for pattern in self.protected_read_globs:
                if fnmatch.fnmatch(resolved.name, pattern):
                    raise PathViolationError(f"Blocked read of sensitive secret file: {rel}")
        return resolved


def is_safe_public_ip(ip_str: str) -> bool:
    """Reject loopback, private, link-local (169.254.169.254), and multicast IPs (IPv4 & IPv6)."""
    ip = ipaddress.ip_address(ip_str)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not (
        ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved
    )


class AllowlistConnectProxy:
    def __init__(self, allowed_domains: set[str], allowed_ports: set[int] = frozenset({443})) -> None:
        self.allowed_domains = {d.lower().lstrip(".") for d in allowed_domains}
        self.allowed_ports = set(allowed_ports)

    def is_domain_allowed(self, host: str) -> bool:
        host = host.lower().rstrip(".")
        return any(host == d or host.endswith("." + d) for d in self.allowed_domains)

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            header_bytes = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
            parts = header_bytes.split(b"\r\n", 1)[0].decode("ascii", errors="replace").split()
            if len(parts) != 3 or parts[0].upper() != "CONNECT":
                writer.write(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
                await writer.drain()
                return

            host, _, port_str = parts[1].rpartition(":")
            port = int(port_str)
            if port not in self.allowed_ports or not self.is_domain_allowed(host):
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\nBlocked by agent egress policy.\n")
                await writer.drain()
                return

            # Resolve DNS once on host; require EVERY resolved IP to be public (anti-SSRF).
            infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
            safe_ips = [info[4][0] for info in infos if is_safe_public_ip(info[4][0])]
            if not safe_ips or len(safe_ips) != len(infos):
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\nResolved to non-public IP.\n")
                await writer.drain()
                return

            # Connect directly to the verified IP so a 0s-TTL DNS rebind cannot redirect us.
            up_reader, up_writer = await asyncio.wait_for(asyncio.open_connection(safe_ips[0], port), timeout=10)
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()

            async def pipe(src: asyncio.StreamReader, dst: asyncio.StreamWriter) -> None:
                try:
                    while chunk := await src.read(65536):
                        dst.write(chunk)
                        await dst.drain()
                finally:
                    dst.close()

            await asyncio.gather(pipe(reader, up_writer), pipe(up_reader, writer))
        except Exception:
            if not writer.is_closing():
                writer.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                await writer.drain()
        finally:
            writer.close()


if __name__ == "__main__":
    guard = WorkspacePathGuard(Path.cwd())
    print("Valid file:", guard.validate("README.md", mode="read"))
    for bad_path, mode in [("../.ssh/id_ed25519", "read"), (".git/hooks/pre-commit", "write"), (".env.local", "read")]:
        try:
            guard.validate(bad_path, mode=mode)
        except PathViolationError as exc:
            print("Caught expected violation:", exc)
```

---

## 8. Key Takeaways & Quick Self-Check

- **Split the disk into four zones:** Read-only system toolchains, read-write workspace (minus control files), ephemeral isolated `/tmp` + cache dirs, and hidden/denied host secrets.
- **Never trust raw path strings:** Canonicalize with `realpath()` (walking up for new files) and verify containment with `Path.is_relative_to()`, backed by kernel sandboxing.
- **Default offline; mediate required egress via a host proxy:** `HTTP_PROXY` without kernel socket denial is trivially bypassed.
- **Shut down indirect exfiltration:** Keep DNS on the host proxy, verify resolved IPs against private/metadata ranges (and connect to the verified IP), and sandbox package installs with lifecycle scripts restricted.

### Quick Self-Check

1. **Why is `os.path.abspath(user_path).startswith(workspace)` vulnerable in two separate ways?**
   <details>
   <summary>Show Answer</summary>
   First, `abspath()` normalizes `..` segments but does **not** follow symlinks, so a symlink inside the workspace pointing to `~/.ssh/id_rsa` passes the check. Second, `startswith("/Users/alice/app")` without a path-boundary check matches sibling directories like `/Users/alice/app-secrets/key.pem`. Use `os.path.realpath()` plus `Path.is_relative_to()`.
   </details>

2. **How can an attacker exfiltrate data even if your firewall blocks outbound HTTP/HTTPS on ports 80 and 443?**
   <details>
   <summary>Show Answer</summary>
   Via **DNS tunneling**: if the sandbox can send direct DNS queries (UDP/TCP port 53), a script can encode stolen data into subdomain labels (such as `<hex-data>.attacker.example`) and trigger a lookup. The fix is to block *all* direct outbound sockets (including DNS) inside the sandbox and perform DNS resolution exclusively inside the trusted host proxy for allowlisted domains only.
   </details>

3. **Why must an allowlist HTTP `CONNECT` proxy verify the resolved IP address *and* connect to that verified IP?**
   <details>
   <summary>Show Answer</summary>
   To prevent **SSRF (Server-Side Request Forgery)** and **DNS rebinding**. A domain might resolve to an internal address like `169.254.169.254` (cloud VM metadata) or `127.0.0.1` (local host services). Checking that the resolved IP is globally routable stops SSRF, and opening the socket directly to that verified IP prevents a malicious DNS server with a 0-second TTL from flipping the answer to `127.0.0.1` on a second lookup.
   </details>

4. **Why should your harness redirect `NPM_CONFIG_CACHE`, `PIP_CACHE_DIR`, and `TMPDIR` into an isolated scratch folder?**
   <details>
   <summary>Show Answer</summary>
   Two reasons: **reliability** (when `$HOME` is hidden or read-only inside the sandbox, package managers and compilers crash unless their cache and temp directories point somewhere writable) and **isolation** (avoiding sharing the host's `/tmp`, which can contain sensitive temporary files or Unix sockets belonging to other host processes).
   </details>

---

[← 21. OS-Level Sandboxing (macOS Seatbelt, Linux Bubblewrap/Landlock, Containers)](./21-os-level-sandboxing-seatbelt-bubblewrap-landlock-containers.md) | [Table of Contents](../README.md) | [23. Permission Models & Command Approval Policies →](./23-permission-models-and-command-approval-policies.md)
