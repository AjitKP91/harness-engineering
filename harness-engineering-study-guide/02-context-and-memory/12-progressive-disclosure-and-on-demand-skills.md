> **Module 2: Context & Memory** | Prerequisites: Chapters 07–11 | Reading Time: ~13 min
>
> [← 11. Tool Output Truncation & Artifact Offloading](./11-tool-output-truncation-and-artifact-offloading.md) | [Table of Contents](../README.md) | [13. Short-Term vs. Long-Term Memory →](./13-short-term-vs-long-term-memory.md)

# 12. Progressive Disclosure & On-Demand Skills

Once your coding agent connects to GitHub, Jira, Slack, Postgres, AWS, and Sentry alongside 40 team playbooks, dumping all 150 tool schemas and all 40 guides on Turn 1 makes it slower, costlier, and noticeably dumber. **Progressive disclosure** shows the agent a lightweight menu upfront and loads full instructions, reference docs, scripts, and niche tools *only when the task needs them*.

---

## 1. The Simple Idea: The Master Mechanic's Workshop

A master mechanic does not strap 300 specialized tools and 60 thick service manuals onto their back just to check tire pressure. Instead they use three layers:
1. **Always on their belt (Core Tools):** 4–6 everyday tools used on nearly every job.
2. **A clean wall index (Lightweight Catalog):** Labeled drawers and one-line manual titles that take two seconds to scan.
3. **Pull on demand (Deep Capabilities):** Only when a slipping transmission rolls in do they open the *Transmission* drawer and grab the exact manual and specialized tool.

**What breaks without progressive disclosure?**
- **Massive "hello tax":** Tens of thousands of tokens billed before the user finishes one sentence.
- **Wrong-tool picks:** Choosing among 100 overlapping schemas (`search_issues`, `list_tickets`, `query_bugs`) slashes selection accuracy.
- **Cross-domain rule collisions:** A "Strict Production Migration Guide" and a "Quick Local Prototype Guide" contradict each other on unrelated tasks.

---

## 2. Why This Matters in a Real Agent Harness

Compare eager loading vs. progressive disclosure for an agent with 6 MCP servers (108 tools) and 25 team playbooks on a 200k-token model:

| Loading Strategy | Breakdown | Startup Tokens |
| :--- | :--- | :--- |
| **Eager Loading (Everything Upfront)** | 108 tools (~43.2k) + 25 guides (~35k) + base prompt/core (~4.8k) | **~83,000 tokens (>40% of window gone!)** |
| **Progressive Disclosure** | 6 core tools (~2.4k) + 25 skill summaries (~1.5k) + 1 `search_tools` (~0.35k) | **~4,250 tokens (~95% reduction)** |

Keeping startup lean avoids early **context rot** (Ch. 09), preserves tool-selection accuracy (which drops sharply past ~30–50 schemas), cuts cold-start TTFT, and protects prompt cache stability.

---

## 3. The Big Picture

Progressive disclosure unfolds in **three stages**, appending newly discovered skills and tools as normal `tool_result` (or `tool_reference`) blocks so the frozen system prefix (Ch. 08) never breaks:

```mermaid
flowchart TD
    Start["User Sends Request"] --> Stage1

    subgraph Stage1["Stage 1: Discovery (Startup - Always Loaded)"]
        Core["Core Tools (read_file, edit_file, bash, search_tools)"]
        Index["Lightweight Skill Catalog (YAML name + description only)"]
    end

    Stage1 --> Decide{"Matches a Skill or needs a Niche Tool?"}

    Decide -- "No (Simple coding task)" --> Direct["Solve with Core Tools (0 extra tokens)"]

    Decide -- "Yes (Needs Domain Guide)" --> LoadSkill["Stage 2A: Activate Skill (Read full SKILL.md body)"]
    Decide -- "Yes (Needs Niche Tool)" --> SearchTool["Stage 2B: Dynamic Tool Search (Query deferred registry)"]

    LoadSkill --> Stage3
    SearchTool --> InjectRef["Return top 3-5 matching Tool Schemas (append-only)"] --> Stage3

    subgraph Stage3["Stage 3: Deep Execution (Strictly On-Demand)"]
        Refs["Read references/ docs only if edge case arises"]
        Scripts["Run deterministic scripts/ via shell tool"]
        ExecTool["Invoke newly discovered niche tool"]
    end

    Stage3 --> Done["Complete Task and Reply to User"]
```

---

## 4. Deep Dive

### 4.1 The Tool & Instruction Bloat Problem vs. Three-Tier Disclosure

Eager loading hurts four mechanics simultaneously: **attention dilution** (50k tokens of irrelevant runbooks drown out the real bug), **schema ambiguity** (`slack_*`, `discord_*`, `teams_*`), **instruction contradiction** across unrelated workflows, and **slower cold starts** (especially on smaller/faster subagent models).

**The three strict disclosure tiers:**
1. **Tier 0 (Index, Startup, ~30–100 tokens/item):** Inject only each skill's `name`, trigger `description`, and path into `<available_skills>`, plus 3–6 core tools and a tool-search tool.
2. **Tier 1 (Activation, On Demand, ~500–3,000 tokens):** When a request matches a skill, load `SKILL.md`; when it needs an external tool, search and expand only the top 3–5 schemas.
3. **Tier 2 (Deep Resources & Scripts, Zero Cost Until Needed):** Keep 40-page edge-case docs in `references/` and deterministic validators in `scripts/`. When the agent runs `scripts/check_unsafe_locks.py`, **only its short pass/fail output enters context**, never the script's source code!

> **Cache-Preservation Rule:** Always deliver Tier 1 & 2 content as appended `tool_result` (or native `tool_reference`) messages. Never splice activated skills back into message #0 (`system`), or you bust the prompt cache.

---

### 4.2 Anatomy of a Skill (`SKILL.md` Open Standard)

The ecosystem converged on the **Agent Skills open standard** (`agentskills.io`, supported across Claude Code, Codex CLI, Gemini CLI, Cursor, and open-source harnesses): a folder containing `SKILL.md` plus optional `scripts/`, `references/`, and `assets/`:

```text
postgres-migrations/
├── SKILL.md       # YAML frontmatter (Tier 0) + concise Markdown guide (Tier 1)
├── scripts/       # Tier 2: Deterministic helper scripts (Python, Bash)
├── references/    # Tier 2: Deep edge-case docs loaded only if needed
└── assets/        # Tier 2: Templates, SQL boilerplates, configs
```

**The 6 `agentskills.io` YAML Frontmatter Fields:**

| Field | Required? | Rules & Purpose |
| :--- | :---: | :--- |
| `name` | **Yes** | Max 64 chars (`a-z`, `0-9`, single `-`); must match parent folder name. |
| `description` | **Yes** | Non-empty, max 1,024 chars. Explains **what** it does, **when** to trigger, and **when NOT** to trigger. |
| `license` | No | License identifier or file ref (e.g., `Apache-2.0`). |
| `compatibility` | No | Max 500 chars; runtime prerequisites (e.g., `Requires Python 3.10+ and psql`). |
| `metadata` | No | Arbitrary string key-value map (`owner`, `version`, `team`). |
| `allowed-tools` | No *(Exp.)* | Space-separated pre-approved tools (e.g., `Read Edit Bash`). |

```markdown
---
name: postgres-migrations
description: Create and validate zero-downtime Postgres migrations. Use when altering tables, indexes, or Alembic/Prisma SQL. Do NOT use for read-only SELECT queries.
license: Apache-2.0
compatibility: Requires Python 3.10+
allowed-tools: Read Edit Bash
---
# Zero-Downtime PostgreSQL Migrations
1. Run deterministic lock check: `python3 scripts/check_unsafe_locks.py <migration.sql>`
2. Always use `CREATE INDEX CONCURRENTLY`; drop columns across 2 PRs (code first, SQL second).
3. Deep refs (read only if needed): `references/zero-downtime-patterns.md`, `references/partitioned-rollbacks.md`, `assets/migration_template.sql`.
```

---

### 4.3 Dynamic Tool Search & Deferred Tool Loading

For 100+ external/MCP tools, hide niche schemas upfront and discover them on demand via two patterns:

#### Pattern A: Provider-Native Deferred Loading (Anthropic Tool Search)
- Leave core tools eager (`defer_loading: false`); set `"defer_loading": true` on niche tools or whole `mcp_toolset` blocks (with optional per-tool carve-outs like keeping `google-drive:search_files` eager). Deferred tools cost **0 startup tokens**.
- Attach a built-in server-side search tool:
  - **Regex (`tool_search_tool_regex_20251119`):** Model queries with Python regex (`(?i)github.*pull_request`, up to 200 chars); best for predictable prefixes.
  - **BM25 (`tool_search_tool_bm25_20251119`):** Natural-language keyword relevance ranking (`"create pull request review comment"`); best for large or varied catalogs.
- The API returns 3–5 `tool_reference` blocks expanded automatically on subsequent turns **without breaking the cached prefix**.

#### Pattern B: Harness-Side Tool Search (Provider-Agnostic)
1. **Meta-Tool Proxy (`search_tools` + `call_deferred_tool`):** `search_tools(query)` runs local BM25 over hidden schemas and returns top 5 matches inside a `tool_result`; the model calls `call_deferred_tool(tool_name, arguments)`. Top-level `tools[]` **never changes**, keeping 100% prompt-cache stability across Anthropic, OpenAI, Gemini, and local models.
2. **Dynamic Tool-List Promotion:** Adds matched schemas into `tools[]` on the next turn for native `strict: true` decoding (Ch. 03), trading one prefix cache rebuild for strict grammar enforcement.

---

### 4.4 Balancing Discoverability vs. Token Efficiency

Avoid both **bloat** (too eager) and **invisibility** (hiding tools so completely that the model says *"I don't have Jira access"* instead of searching):

| Strategy | Upfront Tokens (100 tools / 30 skills) | Discoverability | Extra Turns | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **1. Fully Eager** | ~55,000 | 100% | 0 | Small agents (<15 tools, <3 guides) |
| **2. Namespace Hints + Search** | ~2,000 | Medium-High | +1 | Massive enterprise catalogs (100–5,000 tools) |
| **3. Frontmatter Catalog (Skills)** | ~1,800–3,000 | High | +1 | 5–60 domain skills & playbooks |
| **4. Hybrid (Core Eager + Deferred Rest)** | ~3,500–5,000 | Very High | 0 for 80% of turns; +1 for niche | **Production coding agents (Recommended)** |

**Four practical rules:**
1. **Keep the "Everyday 5" eager:** Never defer `read_file`, `edit_file`, `grep`, `glob`, `bash` (deferring them adds a wasted search turn on every task).
2. **Provide a "Map of Continents":** List connected namespaces + counts in `search_tools`'s description (~30 tokens: `github (24), sentry (12), postgres (8), slack (15)`) to prevent invisible capabilities.
3. **Write descriptions as trigger rules:** Include concrete keywords, file types (`values.yaml`, `Chart.yaml`), and *"Do NOT use for..."* exclusions.
4. **Cap catalog size at 2%–5% of context (4k–8k tokens on 200k models):** Above ~100–300 skills, switch the skill catalog itself to a `search_skills` tool.

---

## 5. How Real Harnesses Do It

- **Claude Code:** Scans built-in, plugin, user (`~/.claude/skills/`), and project (`.claude/skills/`) `SKILL.md` frontmatter at startup, loads full bodies on trigger or `/skill-name`, and auto-enables MCP Tool Search (`ENABLE_TOOL_SEARCH=auto`) via `defer_loading` once MCP schemas pass ~10% of context.
- **OpenAI Codex CLI & Gemini CLI:** Support `agentskills.io` `SKILL.md` discovery (e.g., `.agents/skills/`), rendering a compact startup index and loading full guides and helper scripts on demand.
- **Cursor:** Uses `.cursor/rules/*.mdc` with *Always Apply*, *Auto-Attached* (file globs like `src/migrations/**/*.sql`), and *Agent Requested* (short description upfront, full file on demand).
- **MCP Enterprise Gateways:** Combine namespace summaries with BM25/regex search to cut startup token overhead by **85%–95%** while boosting first-try tool accuracy.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Vague skill descriptions (`"Helps with deployments"`) causing silent non-triggering | Include concrete trigger keywords, file types, and *"Do NOT use for..."* rules; test against 10 positive + negative prompts. |
| Splicing activated skills into `system` message #0 | Keep `system` frozen; return activated `SKILL.md` bodies and discovered schemas as appended `tool_result` / `tool_reference` blocks. |
| Turning `SKILL.md` into a 12,000-token monolith | Keep `SKILL.md` crisp (~150–400 lines) and push deep docs into `references/` and deterministic checks into `scripts/`. |
| Deferring everyday core tools (`read_file`, `grep`) | Always keep your 3–6 highest-frequency tools eager to avoid an extra turn on every prompt. |
| Auto-loading skills & scripts from untrusted cloned repos | Gate repo-level skills behind workspace trust checks (Ch. 24, 33), run scripts inside the OS sandbox (Ch. 21), and enforce approvals (Ch. 23). |

---

## 7. Build It Yourself: Mini-Lab

Below is a zero-dependency **Python** progressive-disclosure engine combining (1) an `agentskills.io` `SKILL.md` frontmatter validator and sorted Tier-0 catalog builder, and (2) a BM25-ranked `ToolRegistry` keeping core tools eager while exposing deferred namespaces via `search_tools`.

```python
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SKILL_NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


@dataclass(frozen=True)
class SkillMeta:
    """Tier 0 metadata loaded at startup (~40-80 tokens each)."""
    name: str
    description: str
    skill_md_path: Path
    skill_dir: Path


def parse_skill_frontmatter(skill_md: Path) -> SkillMeta:
    """Validate and parse YAML frontmatter from SKILL.md without external deps."""
    text = skill_md.read_text(encoding="utf-8")
    if not text.startswith("---\n") or (end := text.find("\n---", 4)) == -1:
        raise ValueError(f"{skill_md}: missing YAML frontmatter delimiters '---'")

    fields: dict[str, str] = {}
    for line in text[4:end].splitlines():
        if ":" in line and not line.startswith((" ", "\t", "#")):
            k, v = line.split(":", 1)
            fields[k.strip()] = v.strip().strip('"').strip("'")

    name, desc = fields.get("name", ""), fields.get("description", "")
    if not (1 <= len(name) <= 64) or not SKILL_NAME_RE.match(name) or name != skill_md.parent.name:
        raise ValueError(f"Invalid skill name '{name}' (must match folder '{skill_md.parent.name}')")
    if not (1 <= len(desc) <= 1024):
        raise ValueError(f"Invalid description length in {skill_md}")
    return SkillMeta(name=name, description=desc, skill_md_path=skill_md, skill_dir=skill_md.parent)


def render_skill_catalog(skills: list[SkillMeta]) -> str:
    """Render deterministic, cache-friendly Tier 0 index for the frozen system prompt."""
    if not skills:
        return ""
    lines = ["<available_skills>", "Read a skill's SKILL.md ONLY when the task matches its description."]
    for s in sorted(skills, key=lambda x: x.name):
        lines.append(f"- {s.name} ({s.skill_md_path}): {s.description}")
    lines.append("</available_skills>")
    return "\n".join(lines)


def tokenize(text: str) -> list[str]:
    expanded = re.sub(r"([a-z])([A-Z])", r"\1 \2", text)
    return re.findall(r"[a-z0-9]+", expanded.lower())


@dataclass
class ToolDef:
    name: str
    namespace: str
    description: str
    input_schema: dict[str, Any]
    defer_loading: bool = True
    _tokens: list[str] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        params = " ".join(self.input_schema.get("properties", {}).keys())
        self._tokens = tokenize(f"{self.name} {self.namespace} {self.description} {params}")


class ToolRegistry:
    """Keeps core tools eager and serves deferred schemas via BM25 tool_result responses."""

    def __init__(self) -> None:
        self._tools: dict[str, ToolDef] = {}

    def register(self, tool: ToolDef) -> None:
        self._tools[tool.name] = tool

    def eager_tools_payload(self) -> list[dict[str, Any]]:
        eager = [
            {"name": t.name, "description": t.description, "input_schema": t.input_schema}
            for t in sorted(self._tools.values(), key=lambda x: x.name)
            if not t.defer_loading
        ]
        ns_counts: dict[str, int] = {}
        for t in self._tools.values():
            if t.defer_loading:
                ns_counts[t.namespace] = ns_counts.get(t.namespace, 0) + 1
        if ns_counts:
            summary = ", ".join(f"{ns} ({cnt})" for ns, cnt in sorted(ns_counts.items()))
            eager.append({
                "name": "search_tools",
                "description": f"Discover deferred tools on demand. Namespaces: {summary}.",
                "input_schema": {
                    "type": "object",
                    "properties": {"query": {"type": "string"}, "limit": {"type": "integer", "default": 5}},
                    "required": ["query"],
                },
            })
        return eager

    def search_deferred(self, query: str, limit: int = 5) -> list[dict[str, Any]]:
        deferred = [t for t in self._tools.values() if t.defer_loading]
        q_terms = tokenize(query)
        if not deferred or not q_terms:
            return []
        n_docs = len(deferred)
        avg_dl = sum(len(t._tokens) for t in deferred) / n_docs
        df = {term: sum(1 for t in deferred if term in t._tokens) for term in set(q_terms)}

        scored: list[tuple[float, ToolDef]] = []
        for tool in deferred:
            dl, score = len(tool._tokens), 0.0
            for term in q_terms:
                tf = tool._tokens.count(term)
                if tf:
                    idf = math.log((n_docs - df[term] + 0.5) / (df[term] + 0.5) + 1.0)
                    score += idf * (tf * 2.5) / (tf + 1.5 * (0.25 + 0.75 * dl / avg_dl))
            if score > 0:
                scored.append((score, tool))
        scored.sort(key=lambda pair: (-pair[0], pair[1].name))
        return [{"name": t.name, "description": t.description, "input_schema": t.input_schema} for _, t in scored[:limit]]
```

---

## 8. Key Takeaways & Quick Self-Check

### Key Takeaways
- **Eager loading fails at scale:** Preloading 100+ tool schemas and dozens of playbooks wastes tens of thousands of tokens, dilutes attention, and hurts tool selection.
- **Three tiers keep context sharp:** Tier 0 (tiny sorted index + core tools) → Tier 1 (`SKILL.md` or matched schemas on demand) → Tier 2 (`references/` and deterministic `scripts/` only when needed).
- **`SKILL.md` (`agentskills.io`) is the open portable standard:** Validated YAML frontmatter + concise workflow guide + optional `scripts/`, `references/`, and `assets/`.
- **Deferred tool loading cuts startup tool overhead 85%–95%:** Combine `defer_loading` + BM25/regex Tool Search (or a harness `search_tools` proxy) with a 30-token namespace summary while keeping 3–6 everyday tools eager.
- **Never mutate the frozen prefix:** Append loaded skills and schemas as `tool_result` or `tool_reference` blocks so prompt caching stays hot.

### Quick Self-Check

1. **Why should an activated `SKILL.md` be delivered as a `tool_result` instead of spliced into the system prompt?**
   <details>
   <summary>Show Answer</summary>
   Providers cache prompts strictly from the start forward (prefix caching, Ch. 08). Editing the system prompt busts the cached prefix for the entire conversation, spiking latency and 5x–10x input cost. Appending the skill body as a <code>tool_result</code> keeps the earlier prefix cached.
   </details>

2. **Why is bundling a Python script in `scripts/` often better than writing the same logic as prose inside `SKILL.md`?**
   <details>
   <summary>Show Answer</summary>
   <strong>Reliability and token efficiency:</strong> a local script runs deterministic checks (SQL lock linting, schema validation) with 100% accuracy, and its source code never enters context: only its compact stdout/stderr result does.
   </details>

3. **You deferred all 90 MCP tools behind `search_tools`, and now the agent tells users "I don't have access to Jira" even though 14 Jira tools exist. What broke, and what is the cheapest fix?**
   <details>
   <summary>Show Answer</summary>
   The <strong>invisible capability</strong> bug: the model had no hint Jira tools existed behind <code>search_tools</code>. Add a ~30-token list of connected namespaces and counts (e.g., <code>jira (14), github (22), sentry (10)</code>) directly in <code>search_tools</code>'s description.
   </details>

4. **When should a tool stay eager (`defer_loading: false`) instead of deferred?**
   <details>
   <summary>Show Answer</summary>
   Keep the 3–6 high-frequency core tools (<code>read_file</code>, <code>edit_file</code>, <code>grep</code>, <code>glob</code>, <code>bash</code>, plus any constantly used search tool) eager so everyday prompts don't pay an extra discovery round-trip.
   </details>

---

[← 11. Tool Output Truncation & Artifact Offloading](./11-tool-output-truncation-and-artifact-offloading.md) | [Table of Contents](../README.md) | [13. Short-Term vs. Long-Term Memory →](./13-short-term-vs-long-term-memory.md)
