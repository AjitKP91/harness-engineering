> **Module 4: Sandboxing & Security** | Prerequisites: Chapters 21–24 | Reading Time: ~13 min
>
> [← 24. Prompt Injection Defenses & Trust Boundaries](./24-prompt-injection-defenses-and-trust-boundaries.md) | [Table of Contents](../README.md) | [26. Subagent Spawning & Context Isolation →](../05-multi-agent-and-orchestration/26-subagent-spawning-and-context-isolation.md)

# 25. Secret & Credential Isolation

A deleted source file recovers in two seconds with `git checkout`. A leaked production cloud key, GitHub token, SSH key, or database password cannot be undone: it triggers an immediate security incident and emergency rotation. This chapter covers keeping raw credentials out of sandboxes, LLM prompts, transcripts, and telemetry.

---

## 1. The Simple Idea: Valet Keys and Sealed Envelopes

When you hand a car to a hotel valet, you do not hand over your entire house keyring and credit cards; you hand over a **valet key** (limited scope, expires when you leave) and a **plastic claim ticket** that the billing office swaps for payment only at the approved exit gate.

In an agent harness, four layers mirror that model:
- **Environment scrubbing** keeps personal keys out of child process pockets (preventing inherited `AWS_SECRET_ACCESS_KEY`, `OPENAI_API_KEY`, `GITHUB_TOKEN`, `DATABASE_URL` from leaking via `env`, `printenv`, `curl -v`, stack traces, or `npm` `postinstall` scripts).
- **Proxy-based credential injection** hands the sandbox a worthless placeholder ("claim ticket") while a host proxy swaps in the real secret *only* for an approved host.
- **Redaction pipelines** scrub stray secrets before text hits the LLM, disk transcripts, or telemetry.
- **Ephemeral least-privilege tokens** act as auto-expiring valet keys.

---

## 2. Why This Matters in a Real Agent Harness

An AI coding harness fundamentally changes secret exposure compared to a human terminal:
1. **Tool output leaves your machine:** Anything printed to `stdout`/`stderr` ships over HTTPS to the LLM API on the next turn.
2. **Harnesses persist everything:** Append-only JSONL transcripts (Ch. 37), crash logs, and OpenTelemetry spans (Ch. 38) can duplicate one unredacted `.env` read into five storage systems.
3. **Untrusted third-party code runs inside the process tree:** `npm test`, `pytest`, or `cargo build` executes third-party deps that can read any ambient secret without needing prompt injection.
4. **Static secrets outlive checkpoints:** Unlike file edits reverted via Git checkpoints (Ch. 36), a leaked long-lived token stays live until manually revoked everywhere.

> **Golden rule:** Never put a raw secret inside the sandbox whenever a host proxy, brokered tool, or short-lived scoped token can do the job.

---

## 3. The Big Picture

Real credentials live strictly in the **Host Control Plane**, guarded by two choke points: an outbound **Credential Proxy** and an inbound **Redaction Pipeline**:

```mermaid
flowchart LR
    VAULT["Host Secret Vault (Real Keys & Ephemeral Tokens)"] --> PROXY["Host Egress Credential Proxy"]
    VAULT -->|"Mint Opaque Placeholder"| ENV["Scrubbed Env Builder (Allowlist Only)"]
    ENV --> SBX["Isolated Sandbox (Agent Tools & Tests)"]
    SBX -->|"HTTPS with Placeholder Token"| PROXY
    PROXY -->|"Host Allowed? Swap Real Header"| API["Approved External API (e.g. api.github.com)"]
    PROXY -->|"Host Unapproved? Block / Keep Dummy"| BLK["Denied Egress & Audit Log"]
    SBX -->|"Tool stdout / stderr"| RED["Redaction Pipeline (Exact + Regex + Entropy)"]
    RED -->|"Scrubbed Text Only"| LLM["LLM Context Window"]
    RED -->|"Scrubbed Text Only"| LOG["Transcripts & Telemetry"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 The Five Secret Leak Channels

| Leak Channel | How It Happens | Why Teams Miss It | Primary Defense |
| :--- | :--- | :--- | :--- |
| **1. Inherited Env Vars** | `subprocess.run()` copies `os.environ` (`AWS_*`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`). | Silent until a crash dumps `process.env`. | Allowlist environment scrubbing on every subprocess/PTY. |
| **2. Workspace & Host Files** | `read_file(".env")`, `grep "API_KEY"`, `~/.aws/credentials`, `~/.npmrc`, `~/.netrc`, `~/.ssh/id_ed25519`. | Teams scrub `env` and forget `.env` sits in the repo. | OS sandbox path denies (Ch. 22) + file-tool deny globs (`.env*`, `*.pem`, `*.key`). |
| **3. Command Output & Traces** | `curl -v`, HTTP debug logs, Terraform plans, or tracebacks echo `Authorization` or DB passwords. | Legitimate errors print secrets automatically. | Credential proxy (tool never sees real header) + output redaction. |
| **4. Transcripts & Checkpoints** | Raw tool results saved to `~/.agent/sessions/*.jsonl` or shadow Git snapshots (Ch. 36) include `.env`. | Host logs raw output before UI redaction. | Redact at ingestion upstream of context and disk; exclude secrets from checkpoints. |
| **5. Telemetry & LLM Payloads** | OpenTelemetry spans, Sentry, or API logs attach raw `tool.output`. | Observability hooks auto-capture raw strings. | Single upstream redaction gate feeding LLM, disk, and OTel. |

### 4.2 Environment Scrubbing: Allowlists Over Denylists

A denylist dropping `*KEY*`, `*SECRET*`, and `*TOKEN*` silently leaks `DATABASE_URL`, `REDIS_URL`, `MONGO_URI`, `PGPASSWORD`, `MYSQL_PWD`, `DOCKER_AUTH_CONFIG`, `TWILIO_AUTH`, `SLACK_WEBHOOK`, `SENTRY_DSN`, and custom variables like `ACME_PROD_CRED` or `BILLING_PASS`.

**Use a default-deny allowlist** starting from an empty dict, copying only core system/toolchain vars (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `LC_ALL`, `TMPDIR`, `TZ`, `GOPATH`, `CARGO_HOME`, `VIRTUAL_ENV`) plus a defense-in-depth sensitive-name filter and non-interactive defaults (`CI=true`, `PAGER=cat`, `GIT_TERMINAL_PROMPT=0` from Ch. 17):

```python
import fnmatch
import os
from typing import Mapping

CORE_ENV_ALLOWLIST: frozenset[str] = frozenset({
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM",
    "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP",
    "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "VIRTUAL_ENV", "CONDA_PREFIX", "NODE_ENV",
})
SENSITIVE_NAME_PATTERNS: tuple[str, ...] = (
    "*KEY*", "*SECRET*", "*TOKEN*", "*PASS*", "*PWD*", "*CRED*", "*AUTH*",
    "*COOKIE*", "*SESSION*", "*DSN*", "DATABASE_URL", "REDIS_URL", "MONGO_URI", "AWS_*", "AZURE_*", "GCP_*",
)


def build_scrubbed_env(
    host_env: Mapping[str, str] | None = None,
    extra_allowlist: set[str] | None = None,
    explicit_set: Mapping[str, str] | None = None,
) -> dict[str, str]:
    source = os.environ if host_env is None else host_env
    allowed = set(CORE_ENV_ALLOWLIST) | (extra_allowlist or set())
    scrubbed = {
        k: v for k, v in source.items()
        if k in allowed and not any(fnmatch.fnmatch(k.upper(), p) for p in SENSITIVE_NAME_PATTERNS)
    }
    scrubbed.setdefault("CI", "true")
    scrubbed.setdefault("PAGER", "cat")
    scrubbed.setdefault("GIT_TERMINAL_PROMPT", "0")
    if explicit_set:
        scrubbed.update(explicit_set)
    return scrubbed
```

### 4.3 Proxy-Based Credential Injection (Zero-Secret Sandboxes)

When a sandboxed command legitimately needs authenticated HTTP/Git/registry access, **Proxy-Based Credential Injection** (used in microVM sandboxes like **Gondolin** and enterprise gateways) keeps real keys completely off the sandbox:

1. **Mint a host-bound placeholder:** Store the real secret in host memory and generate an opaque token (`HARNESS_PLACEHOLDER_GH_7a9e...`) bound strictly to an exact host allowlist (`api.github.com`, `github.com`).
2. **Pass only the placeholder into the sandbox:** Set `GITHUB_TOKEN` to the placeholder and force all HTTP/HTTPS traffic through the host proxy (terminating TLS via an ephemeral sandbox CA).
3. **Verify host & swap on the wire:** If the destination matches the allowlist, replace the placeholder in the `Authorization` header with the real token and scrub any echoed secret from responses; if unapproved, **block and log a security alert** (the real token never leaves the host).

```mermaid
flowchart LR
    subgraph Sandbox["Sandbox (Untrusted Zone · GITHUB_TOKEN=PLACEHOLDER_GH_7a9e)"]
        Legit["1. Legitimate tool calls api.github.com\nAuthorization: Bearer PLACEHOLDER_GH_7a9e"]
        Bad["2. Compromised script tries untrusted.example\nAuthorization: Bearer PLACEHOLDER_GH_7a9e"]
    end
    subgraph Proxy["Host Proxy (Trusted Zone)"]
        Allow["Host == api.github.com? YES!\nSwap -> Bearer ghs_real_token\nLogs: 'GH token used for /pulls'"]
        Deny["Host == api.github.com? NO!\nBLOCKED + Security Alert!\nReal token NEVER leaves host"]
    end
    subgraph External["External APIs"]
        GH["api.github.com"]
        Evil["untrusted.example"]
    end

    Legit --> Allow --> GH
    Bad --> Deny -.->|"✗ Blocked"| Evil
```

| Pattern | Sandbox Sees Real Secret? | Works with `git`/`npm`/`curl`? | Complexity | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Raw Env Vars** | Yes (High risk) | Yes | Very low | Throwaway local mocks only; avoid for autonomous agents. |
| **Short-Lived Scoped Token** | Yes (time/scope limited) | Yes | Low | Baseline when a proxy is impractical (e.g., 15-min single-repo token). |
| **Proxy Credential Injection** | **No** (Placeholder only) | Yes (proxy + sandbox CA) | Medium | Gold standard for sandboxes needing HTTP/Git/registry auth. |
| **Host-Side Brokered Tools (MCP/RPC)** | **No** (Runs on host) | N/A (Structured tool) | Medium | High-privilege APIs (PRs, Slack, deploys) needing argument policies. |

> **Nuance:** Credential proxies stop **key theft**, not bad actions against an *allowed* host (like deleting a repo on `api.github.com`). Always combine with least-privilege token scoping (Sec. 4.5) and approval policies (Ch. 23).

### 4.4 Redaction Pipelines for Tool Outputs, Logs, and LLM Prompts

Run a synchronous redaction pipeline on *every* tool output before LLM context, transcripts, or telemetry, layering **three detection engines**:

1. **Exact-Value Dynamic Registry:** Register known host env secrets and proxy secrets at startup, **plus their Base64 and URL-encoded variants**, for zero false negatives even on custom token formats.
2. **Structured Prefix & Regex Rules (Gitleaks / TruffleHog style):**

| Secret Type | Recognizable Pattern / Prefix | Notes |
| :--- | :--- | :--- |
| **GitHub Tokens** | `ghp_`, `gho_`, `ghs_`, `github_pat_` | High precision, near-zero false positives. |
| **AWS Access Keys** | `AKIA[0-9A-Z]{16}`, `ASIA[0-9A-Z]{16}` | Pair with nearby secret-key scanning. |
| **LLM Provider Keys** | `sk-ant-...`, `sk-proj-...` / `sk-...`, `AIza...` | Prevents the harness leaking its own API key. |
| **Private Key Blocks** | `-----BEGIN (RSA\|EC\|OPENSSH\|PRIVATE) KEY-----` | Redact the full PEM block through `-----END ...-----`. |
| **DB / Basic Auth URLs** | `(postgres\|mysql\|mongodb\|redis)://[^:\s]+:([^@\s]+)@` | Redact password group only so host/port stay debuggable. |
| **JWTs** | `eyJ[A-Za-z0-9_-]{10,}\.eyJ...\.[A-Za-z0-9_-]{10,}` | Often present in HTTP bearer logs. |

3. **Context-Aware Shannon Entropy:** Normal identifiers score ~3.0–3.8 bits/char; random Base64/URL-safe tokens score ~4.5–5.9 bits/char, while hex keys cap at $\log_2(16) = 4.0$ bits/char. Trigger entropy redaction (length ≥ 20, entropy ≥ 4.2) **only near sensitive keywords** (`password`, `secret`, `token`, `api_key`, `authorization`, `bearer`, `client_secret`) while exempting pure 40/64-char hex Git SHAs, UUIDs, and `sha512-...` SRI hashes so builds stay debuggable.
4. **Streaming Chunk-Boundary Protection:** A 40-char token can split across two streamed `stdout` chunks (Ch. 02, 17). Maintain a **sliding overlap tail buffer** (~128 bytes) held back until the next chunk arrives, scan `tail + new_chunk`, emit the safe prefix, and flush on EOF.

### 4.5 Ephemeral, Least-Privilege Tokens vs. Static Personal Tokens

| Property | Static Personal Token (PAT, IAM User Key) | Ephemeral Least-Privilege Token (GitHub App, OIDC/STS) |
| :--- | :--- | :--- |
| **Lifespan** | Months, years, or never expires. | **15 minutes to 1 hour** (auto-expires). |
| **Scope** | Entire personal user identity across repos/accounts. | Single repo, branch prefix, or staging namespace. |
| **Audit Identity** | Indistinguishable from the human user. | Distinct bot identity (`agent-runner[bot]`), revocable. |
| **Exposure Impact** | Emergency rotation across machines and CI. | Rapid expiry; minimal blast radius. |

Practical patterns: **GitHub App installation tokens** (`ghs_`, 1h TTL, `contents: write` + `pull_requests: write` on one repo only); **Cloud OIDC** → short-lived **AWS STS** (`ASIA...`) or GCP OAuth tokens; **MCP OAuth 2.0** read-only scopes managed on host (never hand refresh tokens to the sandbox); **Databases** via seeded local containers or read-only PII-anonymized replicas.

---

## 5. How Real Harnesses Do It

- **OpenAI Codex CLI (`shell_environment_policy`):** Configures `config.toml` with `inherit = "core"`, `ignore_default_excludes = false` (stripping `KEY`/`SECRET`/`TOKEN`), wildcard filters (`"AWS_*" = "exclude"`), and safe explicit `set` overrides.
- **Gondolin (Earendil / Armin Ronacher):** Lightweight Linux microVM sandbox with a host-side control plane injecting `GONDOLIN_SECRET_*` placeholders and swapping real credentials on outbound HTTP/TLS only for explicitly allowlisted hosts.
- **GitHub Copilot Coding Agent:** Pairs ephemeral cloud sandboxes with ~1-hour single-repo **GitHub App tokens** (`ghs_`) and an **Agent Firewall** blocking unapproved hosts.
- **Enterprise AI Gateways & Stateless Redaction Proxies (e.g., OVHcloud *Pookie*):** Learn `.env` secrets dynamically at startup alongside Gitleaks patterns and tokenize secrets in real time across streaming SSE and JSON tool payloads before hitting external LLM APIs or logs.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Scrubbing `env` while leaving `.env` readable** | Clean child env, yet `cat .env` prints every DB password to stdout. | Deny `.env*`, `*.pem`, `*.key` in OS sandbox (Ch. 22) + file tools; supply mock `.env.example`. |
| **Credential proxy without strict host binding** | Hijacked script sends `PLACEHOLDER_GH` to an attacker domain and the proxy swaps in the real key, or a `301`/`302`/`307` redirect forwards `Authorization`. | Bind placeholders to exact hostnames (never `*github*`) and block cross-host auth redirects. |
| **Ignoring encoded secret variants** | Exact matching catches `sk-ant-12345` but misses Base64 (`c2stYW50LTEyMzQ1`) or URL-encoded copies. | Auto-register Base64, URL-encoded, and stripped-prefix variants for every known secret. |
| **Redacting only before LLM calls** | API payload is clean, but `session.jsonl` and OpenTelemetry store raw secrets. | Run redaction once at tool output capture, upstream of LLM, UI, transcripts, and telemetry. |
| **Blind high-entropy redaction** | Masks Git SHAs, UUIDs, Docker digests, and lockfile SRI hashes, breaking debugging. | Require nearby sensitive keywords and exempt standard non-secret hash formats. |

---

## 7. Build It Yourself: Mini-Lab — Zero-Secret Credential Proxy + Redaction Pipeline

This Python blueprint pairs a host-side `CredentialProxy` (host-bound placeholders) with a 3-layer `SecretRedactor` (exact + Base64/URL variants, structured regexes, and context-aware Shannon entropy).

```python
import base64
from dataclasses import dataclass
import math
import re
import secrets
from urllib.parse import quote


@dataclass(frozen=True)
class BoundSecret:
    name: str
    real_value: str
    placeholder: str
    allowed_hosts: frozenset[str]


class CredentialProxy:
    """Host-side proxy (outside sandbox); sandbox only ever receives placeholders."""

    def __init__(self) -> None:
        self._by_placeholder: dict[str, BoundSecret] = {}

    def register_secret(self, name: str, real_value: str, allowed_hosts: set[str]) -> str:
        placeholder = f"HARNESS_PH_{name.upper()}_{secrets.token_hex(12)}"
        self._by_placeholder[placeholder] = BoundSecret(
            name=name, real_value=real_value, placeholder=placeholder,
            allowed_hosts=frozenset(h.lower() for h in allowed_hosts),
        )
        return placeholder

    def known_real_secrets(self) -> dict[str, str]:
        return {s.name: s.real_value for s in self._by_placeholder.values()}

    def rewrite_outbound_headers(self, target_host: str, headers: dict[str, str]) -> tuple[bool, dict[str, str], str]:
        host = target_host.lower().strip()
        rewritten = dict(headers)
        for key, val in headers.items():
            for ph, secret in self._by_placeholder.items():
                if ph in val:
                    if host not in secret.allowed_hosts:
                        return False, {}, f"BLOCKED: placeholder '{secret.name}' sent to unapproved host '{host}'"
                    rewritten[key] = val.replace(ph, secret.real_value)
        return True, rewritten, f"ALLOWED: forwarded to '{host}'"


STRUCTURED_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("github_token", re.compile(r"\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("aws_access_key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("anthropic_key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("openai_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b")),
    ("pem_private_key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----")),
    ("db_url_password", re.compile(r"((?:postgres|postgresql|mysql|mongodb|redis)://[^:\s/@]+:)([^@\s]+)(@)")),
]
CONTEXT_ASSIGNMENT_RE = re.compile(
    r"(?i)(\b(?:api[_-]?key|secret|token|password|passwd|bearer|authorization)\b\s*[:=]\s*['\"]?)([A-Za-z0-9+/=_-]{20,})(['\"]?)"
)
PURE_HEX_SHA_RE = re.compile(r"^[0-9a-fA-F]{32,64}$")


def shannon_entropy(text: str) -> float:
    if not text:
        return 0.0
    counts: dict[str, int] = {}
    for ch in text:
        counts[ch] = counts.get(ch, 0) + 1
    n = len(text)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


class SecretRedactor:
    """Deterministic redaction pipeline run upstream of LLM context, logs, and telemetry."""

    def __init__(self, known_secrets: dict[str, str] | None = None) -> None:
        self._exact_variants: list[tuple[str, str]] = []
        for label, value in (known_secrets or {}).items():
            if len(value) < 8:
                continue
            for variant in {value, base64.b64encode(value.encode()).decode(), quote(value, safe="")}:
                self._exact_variants.append((variant, label))
        self._exact_variants.sort(key=lambda pair: len(pair[0]), reverse=True)

    def redact(self, text: str) -> str:
        result = text
        for variant, label in self._exact_variants:
            if variant in result:
                result = result.replace(variant, f"[REDACTED:{label}]")
        for label, pattern in STRUCTURED_PATTERNS:
            result = pattern.sub(r"\1[REDACTED:db_password]\3" if label == "db_url_password" else f"[REDACTED:{label}]", result)

        def _mask_entropy(match: re.Match[str]) -> str:
            prefix, candidate, suffix = match.group(1), match.group(2), match.group(3)
            if candidate.startswith("HARNESS_PH_") or PURE_HEX_SHA_RE.match(candidate):
                return match.group(0)
            return f"{prefix}[REDACTED:high_entropy_secret]{suffix}" if shannon_entropy(candidate) >= 4.2 else match.group(0)

        return CONTEXT_ASSIGNMENT_RE.sub(_mask_entropy, result)


if __name__ == "__main__":
    proxy = CredentialProxy()
    ph = proxy.register_secret("github_token", "ghs_DEMO_REAL_SHORTLIVED_TOKEN_9876543210", {"api.github.com"})
    print("Sandbox env:", f"GITHUB_TOKEN={ph}")
    print("Approved ->", proxy.rewrite_outbound_headers("api.github.com", {"Authorization": f"Bearer {ph}"})[::2])
    print("Blocked  ->", proxy.rewrite_outbound_headers("untrusted.example", {"Authorization": f"Bearer {ph}"})[::2])

    redactor = SecretRedactor(proxy.known_real_secrets())
    raw_log = (
        "git_sha=4b825dc642cb6eb9a060e54bf8d69288fbee4904\n"
        "DB=postgres://app:SuperS3cretPass@db.internal:5432/prod\n"
        "X-Custom-Token: 9fK2mP8qR4vW1xZ7bN5cL0jH3tY6uA\n"
        f"echo_b64={base64.b64encode(b'ghs_DEMO_REAL_SHORTLIVED_TOKEN_9876543210').decode()}\n"
    )
    print("\nRedacted output:\n" + redactor.redact(raw_log))
```

**Extend this mini-lab:** (1) Add a streaming redactor with a 128-byte overlap tail buffer for chunk-split tokens; (2) add response scrubbing in `CredentialProxy` to replace any echoed real credential back with its placeholder before returning bytes into the sandbox.

---

## 8. Key Takeaways & Quick Self-Check

- **Map all five leak channels:** Inherited env vars, workspace/host secret files (`.env`, `~/.ssh`), command output/tracebacks, disk transcripts/checkpoints, and LLM/telemetry payloads.
- **Scrub child environments with an allowlist:** Start from an empty dict and inherit only core system vars (`PATH`, `HOME`, `LANG`, `TMPDIR`), never raw `os.environ`.
- **Use proxy-based credential injection:** Give the sandbox an opaque placeholder; let a host proxy inject the real credential *only* for allowlisted hosts.
- **Run layered redaction upstream of everything:** Combine exact-value matching (+ Base64/URL variants), structured provider regexes, and context-aware Shannon entropy (plus sliding chunk tails) before LLM, disk, or telemetry.
- **Prefer ephemeral, least-privilege tokens:** GitHub App tokens (`ghs_`), OIDC/STS sessions, and read-only OAuth scopes shrink worst-case blast radius dramatically.

### Quick Self-Check

1. **Why is an allowlist-based environment scrubber safer than a denylist that blocks `*_KEY`, `*_SECRET`, and `*_TOKEN`?**
   <details>
   <summary>Show Answer</summary>
   Denylists constantly miss non-obvious variable names that still hold live credentials, such as `DATABASE_URL`, `PGPASSWORD`, `REDIS_URL`, `SENTRY_DSN`, or custom company variables like `BILLING_PASS`. An allowlist starts from an empty environment and passes only known-safe system variables (`PATH`, `HOME`, `LANG`, `TMPDIR`, etc.), failing closed by default.
   </details>

2. **In proxy-based credential injection, why must every placeholder token be strictly bound to an allowlist of destination hostnames?**
   <details>
   <summary>Show Answer</summary>
   Without host binding, a compromised or prompt-injected process inside the sandbox could send its placeholder token to any external domain, and the proxy would obligingly swap in the real secret and deliver it straight to the attacker. Binding each placeholder to exact allowed hosts (e.g., `api.github.com` only) ensures the real credential is never injected on unauthorized outbound traffic.
   </details>

3. **Why should Shannon entropy scanning in a coding agent be context-aware rather than applied blindly to all command output?**
   <details>
   <summary>Show Answer</summary>
   Software repositories and build logs are packed with legitimate high-entropy strings that are *not* secrets, such as Git commit SHAs, UUIDs, Docker image digests, and `package-lock.json` integrity hashes. Blind entropy scanning redacts those hashes and breaks debugging. Pairing entropy thresholds with nearby sensitive keywords (`password`, `token`, `secret`, `bearer`) and exempting standard hash formats keeps false positives low.
   </details>

4. **Why are short-lived GitHub App installation tokens (`ghs_`) or OIDC/STS sessions much safer for autonomous coding agents than a developer's static Personal Access Token (PAT)?**
   <details>
   <summary>Show Answer</summary>
   Static PATs often carry broad permissions across all of a developer's repositories, never expire (or last months), and blur agent actions with human actions in audit logs. Ephemeral tokens expire automatically (typically within 15–60 minutes), are scoped to the minimum permissions on a single repository or staging role, and carry a distinct bot/workload identity for clean auditing and instant revocation.
   </details>

---

[← 24. Prompt Injection Defenses & Trust Boundaries](./24-prompt-injection-defenses-and-trust-boundaries.md) | [Table of Contents](../README.md) | [26. Subagent Spawning & Context Isolation →](../05-multi-agent-and-orchestration/26-subagent-spawning-and-context-isolation.md)
