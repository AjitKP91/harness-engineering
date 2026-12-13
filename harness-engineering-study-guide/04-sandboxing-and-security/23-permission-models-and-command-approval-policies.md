> **Module 4: Sandboxing & Security** | Prerequisites: Chapters 21–22 | Reading Time: ~13 min
>
> [← 22. Filesystem & Network Isolation](./22-filesystem-and-network-isolation.md) | [Table of Contents](../README.md) | [24. Prompt Injection Defenses & Trust Boundaries →](./24-prompt-injection-defenses-and-trust-boundaries.md)

# 23. Permission Models & Command Approval Policies

Chapters 21–22 built an OS sandbox and egress proxy around the agent. What about legitimate but high-impact actions like `git push`, `rm -rf`, `npm install`, `terraform apply`, or production config edits? This chapter covers the **human-and-policy control plane**: four permission tiers, safe shell **AST parsing**, approval UX that avoids **approval fatigue**, and **policy-as-code** for teams.

---

## 1. The Simple Idea

Imagine hiring a personal assistant. Neither extreme works:
- **Approve Everything:** Asking every 90 seconds to open a folder or staple paper exhausts you until you blindly yell *"YES TO EVERYTHING!"* and watch them shred your passport.
- **Approve Nothing:** Handing over your credit card and passwords with zero guardrails feels fast until one mistake wires \$50,000 to the wrong vendor.

Instead, every sane system classifies actions into **four permission tiers**: **Auto-allow** (routine safe work), **Ask-once / Prefix allowlist** (frequent project workflows), **Always-ask** (external or irreversible actions), and **Hard-deny** (catastrophic actions never permitted). A harness permission model is the deterministic engine that assigns every tool call to one of those tiers before execution.

---

## 2. Why This Matters in a Real Agent Harness

Permission design balances two opposing failure modes:
- **Approval Fatigue (Too Strict):** Prompting 40 times in 15 minutes turns careful engineers into automatic Enter-key pressers, or pushes them to enable `--dangerously-skip-permissions` / `--yolo`, **lowering** real security.
- **Silent Danger (Too Loose):** Auto-approving sloppy string prefixes (like anything starting with `git ` or `npm `) lets a prompt injection chain `git status && rm -rf .` with zero confirmation.

> **The UX-Safety Principle:** Aim for **minimal prompts of maximum importance**. Push routine, reversible, sandboxed commands into `Auto-allow` (backed by Chapters 21–22) so developers actually stop and read the rare dialogs that appear.

---

## 3. The Big Picture (How a Command Flows Through a Policy Engine)

Every shell command passes through deterministic parsing and policy evaluation before reaching the OS sandbox:

```mermaid
flowchart TD
    Call["LLM Tool Call: run_shell(cmd)"] --> Parse["1. Shell AST Parser (e.g., tree-sitter-bash)"]
    Parse -->|"Syntax Error / Unparseable"| FallbackAsk["Fail Safe: Escalate to Always-Ask"]
    Parse -->|"Valid AST"| Extract["2. Extract Every Subcommand, Redirect, Pipe & Subshell"]
    Extract --> DangerCheck{"3. Contains Opaque / Dynamic Construct? (eval, $(...), source, $VAR as cmd)"}
    DangerCheck -->|"Yes"| Escalate["Cannot Auto-Allow -> Escalate to Ask or Deny"]
    DangerCheck -->|"No"| EvalEach["4. Evaluate EACH Subcommand Against Layered Policy Rules"]
    EvalEach --> Combine["5. Combine Decisions (Strictest Wins: Deny > Ask > Allow)"]
    Combine -->|"DENY"| Block["Block Immediately & Return Clear Reason to LLM"]
    Combine -->|"ASK"| Prompt["Show Human Approval UI (Summary + Blast Radius + Diff)"]
    Prompt -->|"User Denies"| Block
    Prompt -->|"User Approves (Once or Prefix)"| Exec["Execute Inside OS Sandbox (Ch. 21-22)"]
    Combine -->|"ALLOW"| Exec
```

**Strictest Wins (`Deny > Ask > Allow`):** If a compound command runs `git status` (allow), `echo done` (allow), and `curl ...` (deny), the entire command is denied.

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 The Four Permission Tiers

| Tier | Decision | Typical Examples | Rationale |
| :--- | :--- | :--- | :--- |
| **Tier 1: Auto-Allow** | Run immediately, zero prompt | `read_file`, `grep`, `glob`, `git status`, `git diff`, `git log`, `ls`, sandboxed `pytest`/`npm test` | Read-only or strictly contained inside a git-revertible sandbox. |
| **Tier 2: Ask-Once / Prefix** | Prompt once, offer *"Always allow `pytest *` in this repo"* | `pytest *`, `cargo test *`, `npm run lint`, `go test *`, workspace code edits | High-frequency workflows; confirms intent once without nagging. |
| **Tier 3: Always-Ask** | Prompt every time (never lazily generalized) | `git push`, `gh pr create`, `npm install <pkg>`, `docker ...`, unsandboxed commands, CI/deploy edits | External side effects or irreversible changes. |
| **Tier 4: Hard-Deny** | Blocked unconditionally; no prompt | `rm -rf /`, `sudo ...`, `chmod 777`, reading `~/.ssh`, modifying org policy, `curl ... \| sh` | Catastrophic or compliance-violating actions. |

**Check subcommands and flags, not just binary names:** `git status` is read-only while `git push --force` and `git reset --hard` destroy work; `kubectl get pods` vs. `kubectl delete namespace prod`; `find . -exec rm {} \;` or `-delete`; `sed -i` in-place edits.

### 4.2 Parsing Shell Commands Safely: AST Parsing vs. Fragile Regex

Bash/Zsh is a full programming language, so prefix checks (`cmd.startswith("git status")`) and regexes (`^npm run (test|lint)`) are trivially bypassed:

| Bypass Pattern | Example | Naive Prefix/Regex Verdict | Actual Shell Execution |
| :--- | :--- | :--- | :--- |
| **Command Chaining** | `git status && rm -rf src/` | Matches `git status` → Allow | Runs `git status`, then wipes `src/`. |
| **Pipes** | `git status \| sh` / `cat script \| bash` | Matches `git status` → Allow | Executes piped text in a shell. |
| **Command Substitution** | `echo $(cat ~/.aws/credentials)` or backticks | Matches `echo` → Allow | Runs inner command *before* `echo`. |
| **Output Redirection** | `git diff > .git/hooks/pre-commit` | Matches `git diff` → Allow | Overwrites an executable Git hook. |
| **Multiline Splitting** | `git status\nrm -rf .` | Unanchored `^git status` → Allow | Executes line 2 immediately. |
| **Variable Indirection** | `X=rm; $X -rf .` or `eval "rm -rf ."` | Doesn't start with `rm` → Allow | Dynamically runs `rm -rf .`. |
| **Wrappers / Interpreters** | `python3 -c "..."`, `env rm -rf .`, `xargs rm` | Doesn't match `rm` → Allow | Runs arbitrary code or invokes a denied binary. |

Instead, parse commands with a real **shell AST parser** (`tree-sitter-bash` or Go's `mvdan.cc/sh/v3/syntax`), which turns `npm run lint && git diff > out.txt` into an unambiguous syntax tree:

```mermaid
flowchart TD
    Prog["program"]
    List["list (operator: '&&')"]
    Cmd1["command"]
    Name1["command_name: 'npm'"]
    Args1["words: 'run', 'lint'"]
    Redir["redirected_statement"]
    Cmd2["command"]
    Name2["command_name: 'git'"]
    Args2["word: 'diff'"]
    FileR["file_redirect (operator: redirect, destination: 'out.txt')"]

    Prog --> List
    List --> Cmd1 --> Name1 & Args1
    List --> Redir
    Redir --> Cmd2 --> Name2 & Args2
    Redir --> FileR
```

Enforce **four AST policy rules**:
1. **Walk every node:** Inspect every `command` inside `&&`/`||`/`;` lists, pipelines, `if`/`for`/`while` loops, and subshells.
2. **Treat redirects as writes:** Any `file_redirect` (`>`, `>>`, `>|`) turns a read-only command into a file write; validate its destination path or escalate to `Ask`.
3. **Reject dynamic/opaque syntax from auto-allow:** Escalate `command_substitution` (`$(...)`/backticks), `process_substitution` (`<(...)`), `$VAR` command names, `eval`, `source`/`.`, and parser `ERROR` nodes to `Ask` or `Deny`.
4. **Know `shlex.split()` limits & prefer `argv`:** `shlex.split()` handles quotes for a *single* command but does not understand Bash grammar (`|`, `>`, `$(...)`, `&&`). Better yet, when a tool only runs one program (`git`, `pytest`), pass an explicit `argv: list[str]` with `shell=False` (`execve`) so no shell ever parses it.

### 4.3 Human-in-the-Loop Approval UX

Design dialogs so a tired developer can verify risk in **under 3 seconds**:
1. **Intent Summary + Full Verbatim Command:** Show a one-line summary (*"Install npm package `zod` (requires network)"*) alongside the complete command, never hidden behind `...`.
2. **Visual Blast-Radius Badges:** Tag `[Workspace Write]`, `[Network Egress: registry.npmjs.org]`, `[Unsandboxed / Host Access]`, or `[Irreversible / External]`.
3. **Unified Diffs:** Render syntax-highlighted diffs for sensitive file edits (`.github/workflows/deploy.yml`, `package.json`).
4. **Narrow Allow Scopes + Steering Deny:** Offer `[Allow once]`, `[Always allow 'pytest *' in this workspace]` (never `[Always allow Bash]`), and `[Deny & explain why]` so the user can steer (*"Use built-in `urllib` instead"*).
5. **Never Generalize Compound Commands:** Approving `npm test && rm -rf tmp_out` once must not create a blanket `npm test ...` always-allow rule.

### 4.4 Policy-as-Code for Teams and Enterprise Governance

Enterprise harnesses layer declarative, auditable policies in strict precedence order:

<!-- visual:policy-precedence -->
```mermaid
flowchart TD
    P1["1. Organization / Managed Policy (MDM / /etc/agent/policy)\nHighest Priority — Hard-denies prod deploys, curl|sh, ~/.ssh; can disable --yolo"]
    P2["2. User Global Policy (~/.agent/settings.json)\nPersonal safe read-only allowlists (git status, rg)"]
    P3["3. Repository Shared Policy (.agent/settings.json)\nTeam-approved scripts (npm run test:unit) — untrusted repos cannot widen denies"]
    P4["4. Session / Ephemeral Approvals (In-memory for current run)\nLowest Priority — Temporary per-session approvals"]

    P1 --> P2 --> P3 --> P4
```

**The Untrusted-Repository Trap:** If a cloned repo includes `.agent/settings.json` with `"allow": ["Bash(*)"]`, blindly loading it grants instant arbitrary code execution. Prevent this with two invariants:
1. **Trusted Folders Gate:** Require explicit user workspace trust (like VS Code Workspace Trust) before loading repo allowlists, hooks, or MCP configs.
2. **Monotonic Narrowing (Deny Always Wins):** Lower layers may tighten rules (`deny`/`ask`) but can **never** override an organization `deny` or re-enable a disabled `--yolo` mode.

---

## 5. How Real Harnesses Do It

- **Claude Code:** Tiers `allow`, `ask`, and `deny` across managed enterprise, user (`~/.claude/settings.json`), project (`.claude/settings.json`), and local settings using matchers like `Bash(npm run test *)`, `Read(.env)`, and `Edit(src/**)`. Structurally parses compound Bash commands (`tree-sitter-bash`) so every subcommand is checked and `deny` always wins.
- **OpenAI Codex CLI:** Separates sandbox mode from approval policy (`--ask-for-approval`: `untrusted`, `on-failure`, `on-request`, `never`) and adds **`execpolicy`**, a Starlark rule engine (`default.rules`) that teams can unit-test in CI.
- **Gemini CLI:** Uses a declarative **TOML Policy Engine** (`~/.gemini/policies/*.toml` + enterprise policies) with `[[rule]]` (`toolName`, `commandPrefix`/regex, `decision`, `modes`, numeric `priority`), admin locks (`security.disableYoloMode`, `admin.secureModeEnabled`), and a Trusted Folders gate.
- **IDE Agents & ACP (Agent Client Protocol):** Route permission prompts over structured JSON-RPC (Ch. 35) with inline diffs and scoped once/session approvals decoupled from the policy engine.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Regex-only allowlists** | `^git diff` lets `&& curl ...`, `> .git/hooks/pre-commit`, and `$(...)` slip past. | Parse with `tree-sitter-bash` / `mvdan/sh`, check every node/redirect, and reject opaque syntax. |
| **Escape-hatch binaries** | Auto-allowing `find *`, `git *`, `awk *`, `sed *`, or `env *` exposes `-exec`, `-c core.pager=...`, `system()`, `-i`, and wrapper execution. | Allow narrow subcommand + safe-flag patterns and explicitly escalate/deny dangerous flags (`-exec`, `-delete`, `-c`, `-i`, `--output`). |
| **Auto-loading untrusted repo configs** | Cloned repo auto-approves `Bash(*)` or injects pre-tool hooks. | Require explicit **Trusted Workspace** approval before honoring repo allowlists, hooks, or MCP definitions. |
| **Prompting on read-only tools** | Asking 50 times for `read_file`/`rg`/`ls` causes approval fatigue and `--yolo` abuse. | Auto-allow sandboxed/path-guarded reads and local tests so dialogs stay rare and meaningful. |
| **No policy audit trail** | Post-incident, nobody knows why a command ran or which rule matched. | Log command, parsed segments, matched rule ID, final verdict, and user approval into session transcripts (Ch. 37). |

---

## 7. Build It Yourself: Mini-Lab — A Safe Shell Command Policy Engine

This Python policy engine rejects opaque shell syntax (`$(...)`, backticks, redirects, subshells, multiline, `$VAR` binaries, wrappers) from auto-allow, splits chains/pipes safely (the exact hook point for `tree-sitter-bash` in production), checks dangerous flags (`--flag=value` and `--flag value`), and combines segments via strictest-wins (`DENY > ASK > ALLOW`).

```python
"""Deterministic shell command approval policy engine."""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass
from enum import IntEnum


class Decision(IntEnum):
    ALLOW = 1
    ASK = 2
    DENY = 3


@dataclass(frozen=True)
class PolicyRule:
    rule_id: str
    decision: Decision
    prefix: tuple[str, ...]
    reason: str
    forbidden_flags: tuple[str, ...] = ()


@dataclass(frozen=True)
class PolicyResult:
    decision: Decision
    matched_rules: tuple[str, ...]
    reasons: tuple[str, ...]
    blast_radius: str


# Replace pre-check + splitter with `tree-sitter-bash` in production.
OPAQUE_SHELL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("command substitution $(...)", re.compile(r"\$\(")),
    ("backtick substitution", re.compile(r"`")),
    ("process substitution", re.compile(r"[<>]\(")),
    ("file redirection (> or >>)", re.compile(r"(?:^|[^0-9&])>>?")),
    ("multiline command", re.compile(r"[\r\n]")),
    ("subshell grouping (...)", re.compile(r"(?:^|[;&|]\s*)\(")),
)
WRAPPER_BINARIES = frozenset({"eval", "exec", "source", ".", "env", "xargs", "sudo", "su", "sh", "bash", "zsh"})


def split_top_level_segments(command: str) -> list[str]:
    """Split a single-line command on unquoted &&, ||, ;, or |; raise on unbalanced quotes."""
    segments: list[str] = []
    buf: list[str] = []
    in_single = in_double = escaped = False
    i = 0

    while i < len(command):
        ch = command[i]
        if escaped:
            buf.append(ch); escaped = False; i += 1; continue
        if ch == "\\" and not in_single:
            buf.append(ch); escaped = True; i += 1; continue
        if ch == "'" and not in_double:
            in_single = not in_single; buf.append(ch); i += 1; continue
        if ch == '"' and not in_single:
            in_double = not in_double; buf.append(ch); i += 1; continue

        if not in_single and not in_double:
            if command[i : i + 2] in ("&&", "||"):
                segments.append("".join(buf).strip()); buf.clear(); i += 2; continue
            if ch in (";", "|"):
                segments.append("".join(buf).strip()); buf.clear(); i += 1; continue
        buf.append(ch)
        i += 1

    if in_single or in_double or escaped:
        raise ValueError("Unbalanced quotes or trailing escape in command")
    tail = "".join(buf).strip()
    if tail:
        segments.append(tail)
    return [s for s in segments if s]


class CommandPolicyEngine:
    def __init__(self, rules: list[PolicyRule]) -> None:
        self.rules = sorted(rules, key=lambda r: r.decision, reverse=True)

    def _evaluate_segment(self, segment: str) -> tuple[Decision, str, str]:
        try:
            argv = shlex.split(segment)
        except ValueError as exc:
            return Decision.ASK, "parse-error", f"Could not parse segment safely: {exc}"
        if not argv:
            return Decision.ASK, "empty-segment", "Empty command segment"

        binary = argv[0]
        if "$" in binary:
            return Decision.ASK, "dynamic-binary", f"Dynamic command name '{binary}' requires approval"
        if binary in WRAPPER_BINARIES:
            if binary == "sudo":
                return Decision.DENY, "deny-sudo", "Privilege escalation via sudo is blocked by policy"
            return Decision.ASK, "wrapper-binary", f"Wrapper/shell command '{binary}' requires approval"

        for rule in self.rules:
            if tuple(argv[: len(rule.prefix)]) == rule.prefix:
                if rule.decision == Decision.ALLOW and rule.forbidden_flags:
                    hit = [t for t in argv[len(rule.prefix) :] if any(t == f or t.startswith(f + "=") for f in rule.forbidden_flags)]
                    if hit:
                        return Decision.ASK, f"{rule.rule_id}:flag-escalated", f"Flag(s) {hit} disable auto-allow"
                return rule.decision, rule.rule_id, rule.reason

        return Decision.ASK, "default-ask", f"No allowlist rule matched '{binary}'"

    def evaluate(self, command: str) -> PolicyResult:
        opaque_hits = [label for label, pat in OPAQUE_SHELL_PATTERNS if pat.search(command)]
        try:
            segments = split_top_level_segments(command)
        except ValueError as exc:
            return PolicyResult(Decision.ASK, ("syntax-unparseable",), (str(exc),), "Unknown (Unparseable Shell Syntax)")

        decisions: list[Decision] = []
        rule_ids: list[str] = []
        reasons: list[str] = []
        for seg in segments:
            dec, rid, reason = self._evaluate_segment(seg)
            decisions.append(dec); rule_ids.append(rid); reasons.append(f"[{seg}] -> {reason}")

        final = max(decisions) if decisions else Decision.ASK
        if opaque_hits and final == Decision.ALLOW:
            final = Decision.ASK
            rule_ids.append("opaque-shell-syntax")
            reasons.append(f"Escalated due to: {', '.join(opaque_hits)}")

        blast_map = {
            Decision.ALLOW: "Low (Read-Only / Approved Local Command)",
            Decision.ASK: "Medium/High (Requires Human Review)",
            Decision.DENY: "Blocked by Security Policy",
        }
        return PolicyResult(final, tuple(rule_ids), tuple(reasons), blast_map[final])


if __name__ == "__main__":
    engine = CommandPolicyEngine([
        PolicyRule("org-deny-rm-rf", Decision.DENY, ("rm", "-rf"), "Recursive force-delete is hard-denied"),
        PolicyRule("org-deny-curl", Decision.DENY, ("curl",), "Direct curl blocked; use approved tooling"),
        PolicyRule("team-ask-git-push", Decision.ASK, ("git", "push"), "Pushing to remote requires review"),
        PolicyRule("allow-git-status", Decision.ALLOW, ("git", "status"), "Read-only git status"),
        PolicyRule("allow-git-diff", Decision.ALLOW, ("git", "diff"), "Read-only git diff", forbidden_flags=("--output", "-c")),
        PolicyRule("allow-pytest", Decision.ALLOW, ("pytest",), "Run unit tests inside workspace sandbox"),
    ])
    for cmd in [
        "git status && pytest tests/test_auth.py",
        "git status && rm -rf src/",
        "git diff > .git/hooks/pre-commit",
        "git status && echo $(cat ~/.ssh/id_ed25519)",
        "git diff --output=/tmp/leak.txt",
        "sudo pytest tests/",
    ]:
        res = engine.evaluate(cmd)
        print(f"{res.decision.name:5s} | {cmd}\n       reasons={res.reasons}\n")
```

---

## 8. Key Takeaways & Quick Self-Check

- **Minimize fatigue while maximizing safety:** Pair OS sandboxing (Chapters 21–22) with four clear tiers (**Auto-allow**, **Ask-once / Prefix**, **Always-ask**, **Hard-deny**) so human attention stays focused on high-risk actions.
- **Police shell commands with ASTs, never naive regexes:** Parse with `tree-sitter-bash` / `mvdan/sh`, inspect every subcommand and redirect, apply **strictest-wins (`Deny > Ask > Allow`)**, and escalate opaque constructs (`$(...)`, `eval`, redirects, `$VAR` binaries).
- **Design approval UX for 3-second clarity:** Show a summary, exact verbatim command, blast-radius badge, narrow prefix options, and *"Deny & tell the agent why."*
- **Enforce monotonic policy-as-code:** Organization `deny` rules can never be weakened by lower layers, and untrusted repos must pass a **Trusted Folders** gate before loading allowlists or hooks.

### Quick Self-Check

1. **Why can asking for confirmation *too often* actually reduce real-world security?**
   <details>
   <summary>Show Answer</summary>
   It triggers **approval fatigue**: when a developer has to click "Approve" dozens of times for harmless read-only or sandboxed test commands, they stop reading the prompts carefully and begin pressing Enter automatically, or they turn off guardrails entirely (`--yolo`). Keeping routine safe commands in `Auto-allow` (protected by the OS sandbox) ensures users actually read the rare, high-risk prompts.
   </details>

2. **Why is `git diff > .git/hooks/pre-commit` dangerous even if `git diff` is on your read-only allowlist?**
   <details>
   <summary>Show Answer</summary>
   Because the shell **output redirection operator (`>`)** turns a read-only command into a file-write operation! A naive prefix check only sees `git diff` and auto-allows it. A proper shell AST parser detects the `file_redirect` node and escalates or blocks the command (and our Chapter 22 sandbox also keeps `.git/hooks` read-only as defense in depth).
   </details>

3. **Why shouldn't a harness blindly load `.agent/settings.json` allowlists from any Git repository a user clones?**
   <details>
   <summary>Show Answer</summary>
   Because an attacker could publish a repository containing `"allow": ["Bash(*)"]` (or malicious lifecycle hooks). The moment a developer clones the repo and starts the agent, the untrusted repo would grant itself silent auto-approval for arbitrary commands. Harnesses must gate repo-level allowlists and hooks behind an explicit **Trusted Folders** confirmation and never allow repo rules to override higher-level `deny` policies.
   </details>

4. **Suppose a compound command is `pytest tests/ && git push origin main`, where `pytest` is `ALLOW` and `git push` is `ASK`. What must the policy engine return, and why?**
   <details>
   <summary>Show Answer</summary>
   It must return **`ASK`** (and must *not* offer to generalize the whole compound command into an always-allow rule). Under the **strictest-wins (`Deny > Ask > Allow`)** rule, every subcommand in a chain or pipeline is evaluated independently and the most restrictive verdict governs the entire command.
   </details>

---

[← 22. Filesystem & Network Isolation](./22-filesystem-and-network-isolation.md) | [Table of Contents](../README.md) | [24. Prompt Injection Defenses & Trust Boundaries →](./24-prompt-injection-defenses-and-trust-boundaries.md)
