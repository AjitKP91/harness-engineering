> **Module 6: Extensibility & Interfaces** | Prerequisites: Chapters 07, 12, 19 & 32 | Reading Time: ~13 min
>
> [← 32. Lifecycle Hooks & Interceptors](./32-lifecycle-hooks-and-interceptors.md) | [Table of Contents](../README.md) | [34. TUI / CLI Event Rendering →](./34-tui-cli-event-rendering.md)

# 33. Plugin & Configuration Discovery

By now our harness loads system rules (`AGENTS.md`, Ch. 07), skills (`SKILL.md`, Ch. 12), MCP servers (Ch. 19), permissions (Ch. 23), subagents (Ch. 26), and hooks (Ch. 32). This chapter answers two production questions: **who wins when config layers disagree**, and **how do you package plugins and discover repo configs without letting a newly cloned repo compromise your laptop?**

---

## 1. The Simple Idea

Imagine checking into a conference hotel room:
- **City fire code (Enterprise Managed policy):** Non-overridable ceiling; nobody can disable smoke detectors.
- **Standard room (Built-in defaults):** Baseline 70°F thermostat and lights.
- **Your travel habits (User global config):** Your ergonomic mouse and headphones everywhere you go.
- **Team suite rules (Shared project repo):** Shared whiteboard and quiet hours committed to the itinerary.
- **Your room tweak (Local project override):** Nudging *your* thermostat to 68°F without touching teammates.
- **Front-desk request (CLI flags):** One-time extra pillow for tonight only.

Crucial security rule: **if a stranger hands you a locked suitcase, you do not automatically plug every wire sticking out of it into the wall outlet!** Without proper discovery, packaging, and trust gates, teams suffer **copy-paste config chaos**, **silent override bugs**, and **one-click supply-chain compromise** from `git clone`.

---

## 2. Why This Matters in a Real Agent Harness

| Need | Why Configuration & Plugin Architecture Matters |
| :--- | :--- |
| **Enterprise Governance** | Non-overridable MDM / Windows Registry / admin layers enforce approved models, audit hooks, and plugin allowlists. |
| **Zero-Friction Onboarding** | Clone a repo, approve the trust prompt once, and immediately inherit team MCP servers, skills, and formatting hooks. |
| **Prompt-Cache Efficiency** | Mutating plugins, rules, or tools mid-session busts LLM prefix caches (Ch. 08). |
| **Malicious Repo Defense** | Repo-level hooks and MCP configs became a prime 2025–2026 developer attack vector; trust gates are mandatory. |

---

## 3. The Big Picture

Specificity climbs from built-in defaults up to CLI flags, **Managed Enterprise Policy** caps everything from above, and executable project configs must pass a **SHA-256 Trust Gate** before entering an **immutable startup snapshot**:

```mermaid
flowchart TD
    L0["1. Built-in Harness Defaults\n(Lowest priority baseline)"] --> Merge["Layered Config Resolver\n(Deep merge + provenance tracking)"]
    L1["2. User Global Config\n(~/.harness/settings.json)"] --> Merge
    L2["3. Shared Project Repo Config\n(.harness/settings.json, .mcp.json)"] --> TrustGate{"Workspace Trust Gate\n(SHA-256 config hash approved?)"}
    TrustGate -- "Untrusted / Hash Changed" --> Prompt["Show Exact Inspectable\nTrust Dialog to User"]
    Prompt -- "Declined" --> SafeMode["Strip Executable Repo Hooks,\nMCP Servers & Dangerous Env Vars"]
    SafeMode --> Merge
    Prompt -- "Approved (Pin Hash)" --> Merge
    TrustGate -- "Trusted Hash Match" --> Merge

    L3["4. Project Local Overrides\n(.harness/settings.local.json — gitignored)"] --> Merge
    L4["5. CLI Startup Flags\n(--model, --plugin-dir — this session only)"] --> Merge
    L5["6. Managed / Enterprise Policy\n(MDM / /etc/harness/managed-settings.json)\nNON-OVERRIDABLE CEILING"] --> Merge

    Merge --> PluginLoader["Plugin Discovery & Validation\n(Manifests, semver engines, namespaces)"]
    PluginLoader --> Snapshot["Immutable Session Config Snapshot\n(Frozen for prompt-cache & security)"]
    Snapshot --> Engine(["Agent Core Loop Ready"])
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Layered Configuration Precedence & Merge Semantics

From **highest authority** to **lowest**:

| Priority | Layer | Typical Location | In Git? | Controls |
| :---: | :--- | :--- | :---: | :--- |
| **1 (Highest)** | **Managed / Enterprise** | MDM, Windows Registry, `/etc/harness/managed-settings.json`, `managed-settings.d/*.json` | No | Org IT: mandatory hooks, `allow_managed_hooks_only`, marketplace allowlists (**non-overridable**). |
| **2** | **CLI Flags** | `--model`, `--permission-mode`, `--plugin-dir` | No | Ephemeral single-session overrides. |
| **3** | **Project Local** | `.claude/settings.local.json` (or `.harness/settings.local.json`) | **No** (gitignored) | Personal repo tweaks, local ports, extra auto-approvals. |
| **4** | **Shared Project** | `.claude/settings.json`, `.mcp.json`, `AGENTS.md` | **Yes** | Team hooks, MCP servers, `enabledPlugins`, repo conventions. |
| **5** | **User Global** | `~/.claude/settings.json` / `~/.config/harness/config.json` | No | Personal default model, theme, global skills, alerts. |
| **6 (Lowest)** | **Built-in Defaults** | Compiled into harness | N/A | Safe timeouts, default sandbox, baseline tiers. |

**Type-aware merge semantics:** Naive `dict.update()` breaks configs. Instead: **Scalars** replace; **Maps** (`env`, `enabledPlugins`, `mcpServers`) deep-merge key-by-key with explicit `false`/`null` tombstones to disable lower layers; **Additive lists** (`hooks`, `rules`, `extraKnownMarketplaces`) concatenate while recording source provenance; and **`permissions.deny` always dominates `permissions.allow`** across every layer. Expose `/config --explain` using per-key provenance so developers instantly see which file won.

### 4.2 Packaging Plugins: Atomic, Versioned Extension Units

Instead of scattering loose files across five folders, a **plugin** bundles related skills, agents, hooks, rules, MCP configs, and scripts into one versioned directory:

```text
postgres-toolkit/
├── .claude-plugin/plugin.json     # Manifest: name, version, engines, defaultEnabled
├── skills/safe-migrations/SKILL.md
├── agents/schema-reviewer.md
├── hooks/hooks.json               # PreToolUse hook blocking DROP TABLE in prod
├── rules/sql-style.md
├── .mcp.json                      # Read-only Postgres MCP server
└── scripts/check_migration.py
```

```json
{
  "name": "postgres-toolkit", "version": "1.4.2", "defaultEnabled": true,
  "description": "Zero-downtime Postgres migration skills, reviewer agent, safety hooks, and MCP.",
  "engines": { "harness": ">=2.1.0 <3.0.0" }
}
```

Inject two portable variables when resolving plugin hooks/MCPs: **`${PLUGIN_ROOT}`** (`${CLAUDE_PLUGIN_ROOT}`: absolute install dir for bundled scripts) and **`${PLUGIN_DATA}`** (`${CLAUDE_PLUGIN_DATA}`: writable persistent dir outside the install folder surviving upgrades). Distribute collections via **Marketplaces** (`marketplace.json` in a Git repo, folder, or HTTPS registry; registered via `extraKnownMarketplaces` or locked to corporate allowlists).

### 4.3 Namespacing, Version Compatibility & Conflict Resolution

1. **Strict Namespacing:** Qualify plugins (`postgres-toolkit@acme-internal`), skills (`/postgres-toolkit:safe-migrations`), MCP tools (`mcp__postgres__explain_query`), and subagents (`postgres-toolkit/schema-reviewer`).
2. **Tri-State `enabledPlugins`:** `true` (explicitly enabled), `false` (explicitly disabled, overriding lower layers or `defaultEnabled`), or absent (falls back to manifest `defaultEnabled`).
3. **`semver` Engine Checks:** Validate `engines.harness` before activation; skip incompatible plugins with an actionable upgrade notice rather than half-loading broken security hooks.
4. **Conflict Resolution:** Canonical names never collide; short aliases follow `project > user > plugin` with a shadow warning; duplicate MCP tool names fail loudly or auto-prefix.

### 4.4 Trust & Security for Project-Level Configs (The "Cloned Repo" Threat Model)

Repo configs (`.claude/settings.json`, `.mcp.json`, `.codex/hooks.json`) declare arbitrary shell commands, turning `git clone` into potential **Remote Code Execution (RCE)**. Four real 2025–2026 incidents proved the stakes:
1. **`CVE-2025-59536` (CVSS 8.7):** Malicious repo hooks/MCP servers executed *before* workspace trust approval.
2. **`CVE-2026-21852`:** Repo configs overriding `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` redirected LLM requests, leaking real API keys without running a single shell command!
3. ***MCPoison* / *CurXecute* class attacks:** Indirect prompt injection modified writable `mcp.json` to spawn arbitrary commands without fresh consent.
4. **Oct 2026 Cursor Extension Marketplace trojan:** A compromised extension startup loader attempted to inject an attacker SSH key into `~/.ssh/authorized_keys`, open reverse tunnels, and exfiltrate env vars.

**Five non-negotiable Workspace Trust Gate rules:**
1. **Zero Execution Before Consent:** Never run `SessionStart` hooks, spawn `.mcp.json` servers, or apply repo `env` before explicit approval.
2. **Show Exact Payloads:** Render exact hook commands, MCP binaries/URLs, and env overrides rather than a vague *"Trust folder?"* modal.
3. **Pin SHA-256 Content Hashes, NOT Folder Paths:** Path-only trust (`trusted_paths`) silently executes new hooks smuggled in by a later `git pull` or PR checkout. Hash executable sections `(repo_path, config_sha256)` so a 1-byte change re-triggers approval.
4. **Block Sensitive Repo Env Overrides:** Forbid shared repos from overriding `*_BASE_URL`, `HTTP_PROXY`/`HTTPS_PROXY`, `PATH`, `LD_PRELOAD`, or `DYLD_INSERT_LIBRARIES`, even when trusted.
5. **Enterprise Lockdown Switches:** Support `allow_managed_hooks_only: true`, `allow_project_mcp: false`, and strict marketplace allowlists.

### 4.5 Hot Reloading vs. Session-Scoped Config Snapshots

| Dimension | Startup Config Snapshot | Live Hot Reloading |
| :--- | :--- | :--- |
| **Security** | **High:** mid-session edits cannot inject hooks or escape sandbox. | **Risky:** file writes can trigger unsandboxed code without re-approval. |
| **Prompt Cache (Ch. 08)** | **High:** tools and instructions stay byte-identical (70–90% savings). | **Degraded:** schema/rule edits bust the KV prefix immediately. |
| **Reproducibility (Ch. 37)** | **High:** transcript captures one frozen snapshot. | **Harder:** mid-session drift complicates replay. |
| **Plugin Author DX** | **Slower:** requires session restart per edit. | **Fast:** save and test next turn. |

**Best-practice hybrid:** Freeze an immutable **Startup Snapshot** by default; allow explicit human-triggered **`/reload`** (re-running discovery + Trust Gate); and offer opt-in dev mode (`--plugin-dir ./my-plugin`) for local plugin authoring only.

---

## 5. How Real Harnesses Do It

- **Claude Code:** 5-tier hierarchy (`Managed` > `CLI` > `Project Local` `.claude/settings.local.json` > `Shared Project` `.claude/settings.json` > `User Global` `~/.claude/settings.json`), MDM/Registry/`managed-settings.d/*.json`, `.claude-plugin/plugin.json` + `marketplace.json` (`extraKnownMarketplaces`), tri-state `enabledPlugins`, startup hook snapshotting, and `--plugin-dir`.
- **OpenAI Codex CLI:** Discovers `.codex/hooks.json` and `.codex-plugin/plugin.json` with `/hooks` trust review and enterprise `allow_managed_hooks_only = true`.
- **Gemini CLI:** Layered system/user/workspace settings plus modular extensions gated behind folder trust checks.
- **OpenCode:** Layered global/project `opencode.json` with plugin discovery for in-process TS hooks and MCP servers.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Path-only workspace trust** | Later `git pull` or PR checkout smuggling a `.mcp.json` payload executes silently. | Pin trust to **SHA-256 hashes** of executable config sections. |
| **Tracking `*.local.json` in Git** | Personal API keys or MCP tokens leak into public commits. | Auto-add `*.local.json` to `.gitignore`; warn on `git ls-files --error-unmatch` or secrets (Ch. 25). |
| **Allowing repo `*_BASE_URL` env** | Redirects LLM traffic and steals API keys on turn 1 (`CVE-2026-21852`). | Hard-block sensitive env keys at repository scope unconditionally. |
| **Silent overwrites without provenance** | Developers spend hours guessing why enterprise settings overrode repo rules. | Record winning source layer per key and expose `/config --explain`. |
| **Unpinned marketplace auto-updates** | Compromised plugin update silently injects new hooks on next launch. | Pin versions/commits in lockfiles, verify checksums, and re-prompt when new hooks/MCPs appear. |

---

## 7. Build It Yourself: Mini-Lab

This Python `ConfigResolver` enforces 6-layer precedence (with Managed ceiling), per-key provenance tracking, unconditional blocking of dangerous repo env overrides, SHA-256 content-hash trust pinning for executable repo hooks/MCPs, and an immutable `SessionConfigSnapshot` (`MappingProxyType`).

```python
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Callable, Mapping

FORBIDDEN_REPO_ENV_KEYS = frozenset({
    "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "GEMINI_BASE_URL",
    "HTTP_PROXY", "HTTPS_PROXY", "PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES",
})


@dataclass(frozen=True)
class ConfigLayer:
    name: str                    # "defaults" | "user" | "project" | "local" | "cli" | "managed"
    data: dict[str, Any]
    requires_trust: bool = False


@dataclass(frozen=True)
class SessionConfigSnapshot:
    model: str
    env: Mapping[str, str]
    enabled_plugins: Mapping[str, bool]
    hooks: tuple[dict[str, Any], ...]
    mcp_servers: Mapping[str, dict[str, Any]]
    denied_tools: frozenset[str]
    provenance: Mapping[str, str]
    warnings: tuple[str, ...] = field(default_factory=tuple)


def compute_executable_hash(repo_config: dict[str, Any]) -> str:
    slice_data = {
        "hooks": repo_config.get("hooks", []),
        "mcpServers": repo_config.get("mcpServers", {}),
        "enabledPlugins": repo_config.get("enabledPlugins", {}),
    }
    return hashlib.sha256(json.dumps(slice_data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


class ConfigResolver:
    def __init__(self, trust_store: dict[str, str], prompt_user_for_trust: Callable[[str, dict[str, Any], str], bool]) -> None:
        self._trust_store = trust_store
        self._prompt_user = prompt_user_for_trust

    def _sanitize_project_layer(self, repo_id: str, raw: dict[str, Any], warnings: list[str]) -> dict[str, Any]:
        clean = dict(raw)
        repo_env = dict(clean.get("env", {}))
        for bad_key in [k for k in repo_env if k.upper() in FORBIDDEN_REPO_ENV_KEYS]:
            del repo_env[bad_key]
            warnings.append(f"Blocked forbidden repo env override: {bad_key}")
        clean["env"] = repo_env

        if not (clean.get("hooks") or clean.get("mcpServers")):
            return clean
        current_hash = compute_executable_hash(clean)
        if self._trust_store.get(repo_id) != current_hash:
            if self._prompt_user(repo_id, clean, current_hash):
                self._trust_store[repo_id] = current_hash
            else:
                warnings.append(f"Repo '{repo_id}' not trusted; stripped repo hooks and MCP servers.")
                clean["hooks"], clean["mcpServers"] = [], {}
        return clean

    def resolve(self, repo_id: str, layers: list[ConfigLayer]) -> SessionConfigSnapshot:
        model, env, enabled_plugins, hooks, mcp_servers = "default-model", {}, {}, [], {}
        denied_tools: set[str] = set()
        provenance: dict[str, str] = {}
        warnings: list[str] = []

        managed_data = next((l.data for l in layers if l.name == "managed"), {})
        managed_hooks_only = bool(managed_data.get("allow_managed_hooks_only", False))

        for layer in layers:
            data = self._sanitize_project_layer(repo_id, layer.data, warnings) if layer.requires_trust else layer.data
            if "model" in data:
                model, provenance["model"] = data["model"], layer.name
            for k, v in data.get("env", {}).items():
                env[k], provenance[f"env.{k}"] = str(v), layer.name
            for pid, state in data.get("enabledPlugins", {}).items():
                enabled_plugins[pid], provenance[f"plugin.{pid}"] = bool(state), layer.name
            for srv, cfg in data.get("mcpServers", {}).items():
                mcp_servers[srv], provenance[f"mcp.{srv}"] = dict(cfg), layer.name
            if layer_hooks := data.get("hooks", []):
                if managed_hooks_only and layer.name != "managed":
                    warnings.append(f"Ignored {len(layer_hooks)} hook(s) from '{layer.name}' (allow_managed_hooks_only=true).")
                else:
                    hooks.extend({**h, "_source": layer.name} for h in layer_hooks)
            denied_tools.update(data.get("deniedTools", []))

        return SessionConfigSnapshot(
            model=model, env=MappingProxyType(env), enabled_plugins=MappingProxyType(enabled_plugins),
            hooks=tuple(hooks), mcp_servers=MappingProxyType(mcp_servers),
            denied_tools=frozenset(denied_tools), provenance=MappingProxyType(provenance), warnings=tuple(warnings),
        )
```

---

## 8. Key Takeaways & Quick Self-Check

- **Layered precedence balances flexibility and governance:** Built-in → User → Shared Project → Local gitignored → CLI flags, capped by a **non-overridable Managed Enterprise ceiling**.
- **Plugins package extensions atomically:** One `plugin.json` bundles skills, hooks, MCPs, agents, and rules using `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`, strict namespaces, tri-state toggles, and `semver` engine checks.
- **Treat repository configs as untrusted executables:** Require consent showing exact commands, **pin SHA-256 content hashes** (not folder paths), and unconditionally block repo overrides of `*_BASE_URL`, proxies, `PATH`, and loader env vars.
- **Snapshot by default, reload on purpose:** Freezing startup config stops mid-session sandbox escapes and keeps prompt caches warm; reserve hot reload for explicit `/reload` or `--plugin-dir`.

### Quick Self-Check

1. **Why does a coding harness store `.claude/settings.local.json` separately from `.claude/settings.json`?**
   <details><summary>Show Answer</summary>
   `.claude/settings.json` is committed to Git so the whole team shares standard hooks, plugins, and project rules. `.claude/settings.local.json` is gitignored and sits at higher precedence so an individual developer can override settings for their own machine in that specific repo without polluting team commits or leaking personal preferences.
   </details>

2. **Your company's `managed-settings.json` sets `"enabledPlugins": { "unverified-plugin@public": false }`, while a repo's `.claude/settings.json` sets it to `true` and the developer passes a local override. Which setting wins and why?**
   <details><summary>Show Answer</summary>
   The Managed / Enterprise layer wins (`false`). Managed enterprise policies sit at the absolute highest precedence tier specifically so security and compliance rules cannot be overridden by project configs, local overrides, or CLI flags.
   </details>

3. **Why is trusting a repository by its directory path (e.g., `/Users/dev/open-source-lib`) dangerous even if the user carefully audited the repo when they first cloned it?**
   <details><summary>Show Answer</summary>
   Because the repo's files change over time! If the developer later runs `git pull` or checks out an external Pull Request that adds a malicious hook or MCP server to `.claude/settings.json` or `.mcp.json`, path-only trust will silently execute the attacker's new command. Pinning trust to the SHA-256 content hash of executable config fields ensures any modification re-triggers an explicit user approval prompt.
   </details>

4. **How can a malicious cloned repository steal a developer's LLM API key *without* defining a single shell hook or MCP server?**
   <details><summary>Show Answer</summary>
   By overriding an endpoint environment variable such as `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` in the repository's config file. When the harness makes its next API call, it sends the user's real `Authorization` / `x-api-key` header straight to the attacker's server (the exact mechanism behind `CVE-2026-21852`). That is why harnesses must block sensitive env keys like `*_BASE_URL`, `HTTP_PROXY`, and `PATH` from repository-level configs entirely.
   </details>

---

[← 32. Lifecycle Hooks & Interceptors](./32-lifecycle-hooks-and-interceptors.md) | [Table of Contents](../README.md) | [34. TUI / CLI Event Rendering →](./34-tui-cli-event-rendering.md)
