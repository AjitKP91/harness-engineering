> **Module 1: Core Loop & Execution** | Prerequisites: Chapters 01–02 | Reading Time: ~12 min
>
> [← 02. Streaming & Event Parsing](./02-streaming-and-event-parsing.md) | [Table of Contents](../README.md) | [04. Parallel Tool Calling →](./04-parallel-tool-calling.md)

# 03. Tool Schema Design & Structured Outputs

In Chapters 01 and 02, we built the loop and parsed live streams. Now comes the design choice that often improves agent accuracy more than prompt tweaking or model swaps: **how you design the tools the model calls.**

Most teams auto-generate tools directly from REST endpoints with lazy descriptions like `"Reads a file"`, then wonder why the model passes relative paths instead of absolute ones, picks the wrong tool out of 40 lookalikes, or sends `"10"` instead of `10`.

Here is the core mindset shift: **a tool schema is a user interface, and your user is a language model.**

---

## 1. The Simple Idea: Designing a Cockpit for a Pilot Wearing Thick Gloves

Imagine designing cockpit controls for a skilled pilot who has never flown your plane before and is wearing thick winter gloves:

- **85 tiny unlabeled switches** (`fuel_valve_a`, `fuel_pump_v2`, `fuel_check_aux`) make the pilot hesitate and flip the wrong switch.
- **10 clear, distinct switches** with sharp labels (*"LANDING GEAR: pull DOWN only below 200 knots; do NOT use for braking"*), physical detents (`UP` / `DOWN`), and helpful warnings (*"Cannot lower gear above 200 knots; reduce airspeed first"*) let them fly cleanly on the first try.

**What breaks with sloppy tool schemas?**
1. **Format crashes:** Models drop required fields, invent parameter names (`file_path` vs. `path`), or send wrong types.
2. **Tool confusion:** Overlapping tools (`search_files`, `find_files`, `grep_code`) force guesswork.
3. **Token bloat:** Every tool definition sits in context on **every turn**; 60+ bloated tools burn 15,000+ input tokens before the user says `"hello"`.
4. **Blind retries:** Cryptic errors (`Error: EINVAL`) leave the model guessing instead of recovering in one turn.

---

## 2. Why This Matters in a Real Agent Harness

| Lever | Sloppy Schemas | Engineered Schemas |
| :--- | :--- | :--- |
| **Tool selection** | Vague descriptions & 50+ REST endpoints cause wrong picks | 5–15 cohesive tools with "when NOT to use" rules cut selection errors sharply |
| **Syntax & types** | Regex cleanup + retry loops for bad JSON | Constrained decoding (`strict: true`) guarantees schema-valid JSON on token 1 |
| **Token cost & cache** | Giant, unsorted schemas burn tokens and bust cache | Compact, deterministically ordered schemas stay fast and cache-friendly |
| **Error recovery** | Raw codes (`Exit 1`, `ENOENT`) trigger repeat failures | Actionable error hints let the model self-correct on the very next turn |

---

## 3. The Big Picture

Passing a `tools` array engages **two mechanisms that work together on every generated token**: the LLM reads your descriptions as prompt text to decide *what* to pass, while `strict: true` compiles your JSON Schema into a state-machine rulebook that masks out illegal syntax tokens right before each token is picked.

```mermaid
flowchart TD
    DEV["Your Tool Definitions\n(JSON Schema + descriptions)"]

    DEV -- "Always" --> SER["Prompt Context\nAPI serializes names & descriptions\nso the LLM knows what to pass"]
    DEV -- "If strict: true" --> GRAM["Compiled Grammar / State Machine\nServer rulebook tracking which\ntokens are legal at each JSON step"]

    subgraph DECODE["LLM Decode Loop (repeats for every output token)"]
        direction LR
        LLM["LLM Forward Pass\nPredicts probabilities for\nall ~100k next tokens"] --> MASK["Token Masking & Sampler\nSets schema-breaking tokens to 0;\npicks from LLM's legal choices"]
        MASK -- "Feed chosen token back" --> LLM
    end

    SER --> LLM
    GRAM -- "Allowed-token mask\n(filters LLM scores)" --> MASK

    MASK -- "Finished JSON" --> OUT["Schema-Valid JSON Arguments"]
    OUT --> EXEC["Your Harness\nValidates semantics, runs tool,\nreturns result or recovery hint"]
```

You need **both** levers (notice that the LLM always generates every token; `strict: true` never bypasses the model, it only filters out syntax-breaking tokens at sampling time):
- **Descriptions, names, and examples** guide *semantics* (picking the right tool and sensible values).
- **Constrained decoding (`strict: true`)** guarantees *syntax and types* (valid JSON matching your schema).

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 How LLMs "See" Tools Across Providers

**An LLM never executes JSON Schema natively; it only reads tokens.** The API serializes your tool names, descriptions, and JSON Schema into a special block near the top of the prompt. Three rules follow immediately:

1. **Tools cost input tokens on every turn.** A complex tool costs ~150–400 tokens; 50 tools can eat 10,000–20,000 tokens per turn.
2. **Descriptions are prompt text.** `"1-based inclusive starting line"` guides the model just like your system prompt.
3. **Keep tool order deterministic.** Building `tools[]` from an unsorted map changes the prefix between turns and busts prompt caching (Chapter 08).

| Field | Anthropic Messages | OpenAI Responses | Gemini (`functionDeclarations`) |
| :--- | :--- | :--- | :--- |
| **Wrapper** | Object in `tools[]` | `{ "type": "function", ... }` in `tools[]` | Object in `tools[0].functionDeclarations[]` |
| **Schema key** | `input_schema` | `parameters` | `parameters` (or `parametersJsonSchema`) |
| **Strict mode** | `strict: true` | `strict: true` | Native schema enforcement / `responseSchema` |

---

### 4.2 Writing Tool Descriptions as Micro-Prompts

Treat every tool description like a 3-sentence onboarding note for a smart new teammate.

**Bad (ambiguous):**
```json
{
  "name": "search",
  "description": "Searches the project.",
  "input_schema": {
    "type": "object",
    "properties": { "q": { "type": "string" }, "dir": { "type": "string" } },
    "required": ["q"]
  }
}
```
The model has to guess: filenames or contents? Regex or literal? Relative or absolute `dir`? Ignores `node_modules`?

**Good (clear, bounded, strict-ready):**
```json
{
  "name": "grep_code",
  "strict": true,
  "description": "Search file CONTENTS across the repo using ripgrep. Use for function definitions, error strings, or symbol usages. Do NOT use to find files by filename (use find_files instead). Ignores .git and node_modules. Returns at most 50 matching lines.",
  "input_schema": {
    "type": "object",
    "properties": {
      "pattern": {
        "type": "string",
        "description": "Pattern to match. Regex unless fixed_strings is true. Example: 'def verify_token\\('."
      },
      "directory": {
        "type": "string",
        "description": "Workspace-relative folder (e.g. 'src/auth'), or '.' for the whole repo."
      },
      "fixed_strings": {
        "type": "boolean",
        "description": "True to match literally without regex escaping (best for error messages)."
      }
    },
    "required": ["pattern", "directory", "fixed_strings"],
    "additionalProperties": false
  }
}
```

#### The 5-Point Description Checklist
1. **Use unambiguous `verb_noun` names:** `grep_code` and `find_files` beat `search`.
2. **State what it does and what it returns:** Note caps (`"at most 50 matches"`) so the model narrows broad queries.
3. **Add explicit "Do NOT use" sibling pointers:** Steering the model away from lookalike tools is the fastest accuracy win.
4. **Make parameter names carry units and conventions:** `timeout_seconds`, `start_line` (1-based), `iso_date` (`YYYY-MM-DD`).
5. **Give one tiny example** whenever syntax is tricky (regex, globs, dates).

---

### 4.3 Constrained Decoding & Structured Outputs (`strict: true`)

Instead of begging in the prompt for valid JSON, modern APIs enforce your schema mathematically during token generation (both for tool calls via `strict: true` and for structured text responses via `json_schema` output formats like Anthropic's `output_config.format` or OpenAI's `text.format`):

1. Before generation starts, the provider compiles your JSON Schema into a **grammar / finite-state machine** (and caches it for reuse).
2. At every token step, tokens that would violate the schema have their probability masked to **zero** (e.g., right after `{"line": `, only digits or `-` can be sampled; quotes and letters are blocked).
3. The model **cannot** emit invalid JSON, unknown keys, wrong types, or missing required fields.

#### Practical Rules for `strict: true` (Anthropic & OpenAI)

| Rule | What to Do |
| :--- | :--- |
| **Close every object** | Set `"additionalProperties": false` on the root object *and* every nested object (missing it triggers a `400` error). |
| **List all keys in `required` (OpenAI)** | Include every property in `required`; express optional fields as nullable (`"type": ["string", "null"]` or `anyOf` with `null`). |
| **Keep constraints simple** | Prefer basic types and `enum` over complex regexes or numeric bounds (`pattern`/`minimum` support varies across providers; validate complex rules in harness code). |
| **Keep schemas stable** | Providers cache compiled grammars; mutating schemas dynamically per turn triggers slow recompilation. |

> **What `strict: true` does NOT guarantee:**
> 1. **Semantic or security validity:** It ensures `start_line` and `end_line` are integers, *not* that `start_line <= end_line` or that `path` stays inside the workspace.
> 2. **Protection against `max_tokens` truncation:** Hitting the output limit still cuts JSON off mid-string. Always check `stop_reason` (Chapters 01–02).

---

### 4.4 Designing Ergonomic Tool APIs

Human REST APIs assume a developer can chain 6 endpoints mentally; LLM agents pay a full round-trip latency and token tax on every extra call.

#### 1. Right-Size Tool Granularity
- **Too granular:** Splitting one PR lookup into `get_pr_meta`, `list_pr_files`, `get_pr_diff`, `list_pr_comments`, and `get_pr_ci` forces 5 turns just to read a PR.
- **Too bloated:** A single `github(action, repo, pr, issue, branch, ...)` god-tool with 35 optional fields confuses the model.
- **Just right:** Pair flexible **atomic primitives** (`read_file`, `edit_file`, `grep_code`, `run_shell`) with focused **workflow-aligned composites** (`get_pr_details(pr_number, include_diff, include_comments)`) kept to ≤ 6–8 parameters.

#### 2. Constrain Inputs and Bound Outputs
- **Use `enum` over free-form strings:** `"enum": ["summary", "detailed", "paths_only"]` removes spelling guesses completely.
- **Bound returned data:** Add `limit` or `detail_level` parameters so one read call does not dump 5,000 lines of JSON into context.
- **Be safely forgiving on paths:** Deterministically resolve workspace-relative paths (`"src/auth.py"` → `"/repo/src/auth.py"`) while rejecting `..` escapes outside the workspace (Chapter 22).

#### 3. Write Self-Healing Error Messages
Every tool error feeds straight back into the LLM as its next prompt. Follow a 3-part formula: **what failed**, **why**, and **how to recover**.

- **Bad (causes blind retries):** `Error: Patch failed (code 422).`
- **Good (recovers in 1 turn):** `Error: Target snippet not found in src/auth.py (0 matches). Line 40 currently reads 'payload = jwt.decode(...)'. Call read_file on lines 30-55 to verify exact whitespace before retrying.`

---

### 4.5 Avoiding Schema Bloat and Tool Confusion

Handing a model 60+ overlapping tools (common once you connect several MCP servers) degrades selection accuracy and burns 15k–30k tokens on every turn. Keep your active toolset lean (**ideally 5–15 distinct tools**):

1. **Consolidate overlaps:** Merge `list_users`, `find_user_by_email`, and `get_user_by_id` into one `find_users(query, filter_by)`.
2. **Namespace external tools:** Use `github_search_issues` and `slack_search_messages`, never two tools both named `search`.
3. **Scope by phase or subagent:** Omit write/shell tools entirely in Plan Mode (Chapter 30) or read-only researcher subagents (Chapter 26).
4. **Use Progressive Disclosure for huge catalogs:** When connected to 100+ tools, expose a compact index or `search_tools` meta-tool and load full schemas on demand (Chapter 12).

---

## 5. How Real Harnesses Do It

- **Claude Code:** Keeps a small, orthogonal core set (`Read`, `Edit`, `Write`, `Glob`, `Grep`, `Bash`, `WebFetch`, `Task`, `TodoWrite`) with detailed micro-prompt descriptions and uses deferred tool search when large MCP catalogs are attached.
- **OpenAI Codex CLI:** Centers on a minimal surface (`shell` plus a structured `apply_patch` tool) that returns crisp mismatch diagnostics so the model self-corrects drifted patches in one turn.
- **Gemini CLI:** Pairs typed JSON Schemas with `BeforeTool` validation hooks, structured errors, and per-project MCP tool namespacing and filtering.
- **Aider:** Matches edit tool formats (Search/Replace blocks vs. unified diffs) to each model family, showing that schema ergonomics directly shift edit success rates.
- **OpenCode:** Compiles typed Zod schemas into provider JSON Schema and converts validation failures into clear LLM-readable recovery messages.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Auto-exposing 60+ raw backend REST endpoints | Curate 5–15 cohesive, workflow-aligned tools and consolidate redundant reads. |
| Treating `strict: true` as full validation | Validate semantic ranges (`start_line <= end_line`) and workspace security paths in harness code. |
| Vague parameter names (`id`, `query`, `date`) | Encode format/units in names (`start_line`, `timeout_seconds`) and add a 1-line example. |
| Returning terse codes (`ENOENT`, `Exit 1`) | Return actionable recovery hints telling the model what went wrong and what to pass next. |
| Unstable tool order or dynamic descriptions | Keep tool list ordering and descriptions 100% static across a session to preserve prompt cache (Ch. 08). |
| Missing `additionalProperties: false` on nested objects | Use a recursive strict-schema compiler so every object satisfies `strict: true`. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact **Python** module using Pydantic showing all three core patterns: (1) ergonomic typed arguments with enums and micro-prompt descriptions, (2) a recursive `strict: true` schema compiler with cache-stable sorted `required` keys, and (3) deterministic semantic/security validation that turns mistakes into self-healing recovery hints.

```python
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal
from pydantic import BaseModel, Field, ValidationError


# 1. Ergonomic arguments with enum + micro-prompt field descriptions
class SearchCodeArgs(BaseModel):
    pattern: str = Field(
        description="Text or regex to search in file contents. Example: 'verify_exp'."
    )
    directory: str = Field(
        description="Workspace-relative folder (e.g. 'src/auth'), or '.' for repo root."
    )
    mode: Literal["literal", "regex"] = Field(
        description="'literal' for exact strings/errors; 'regex' for flexible patterns."
    )
    max_results: int = Field(
        description="Max matching lines to return (1..100; prefer 30)."
    )


# 2. Recursive compiler for strict: true (OpenAI & Anthropic compatible)
def _enforce_strict(node: dict[str, Any]) -> None:
    if node.get("type") == "object" or "properties" in node:
        node["additionalProperties"] = False
        props = node.get("properties", {})
        node["required"] = sorted(props.keys())  # Deterministic order helps prompt cache
        for prop in props.values():
            if isinstance(prop, dict):
                _enforce_strict(prop)
    if isinstance(node.get("items"), dict):
        _enforce_strict(node["items"])
    for key in ("anyOf", "oneOf", "allOf"):
        for sub in node.get(key, []):
            if isinstance(sub, dict):
                _enforce_strict(sub)
    for defs_key in ("$defs", "definitions"):
        for sub in node.get(defs_key, {}).values():
            if isinstance(sub, dict):
                _enforce_strict(sub)


def build_strict_tool(name: str, description: str, model: type[BaseModel]) -> dict[str, Any]:
    schema = model.model_json_schema()
    schema.pop("title", None)
    _enforce_strict(schema)
    return {
        "name": name,
        "strict": True,
        "description": description,
        "input_schema": schema,  # Use "parameters" for OpenAI Responses API
    }


# 3. Semantic + security validation returning self-healing recovery hints
def validate_search_call(
    raw_args: dict[str, Any], workspace_root: Path
) -> tuple[SearchCodeArgs | None, Path | None, str | None]:
    try:
        args = SearchCodeArgs.model_validate(raw_args)
    except ValidationError as exc:
        return None, None, (
            f"Error: Invalid arguments ({exc.errors()[0]['msg']}). "
            "Pass pattern, directory, mode ('literal'|'regex'), and max_results (1..100)."
        )

    if not (1 <= args.max_results <= 100):
        return None, None, "Error: max_results must be between 1 and 100 (try 30)."
    if not args.pattern.strip():
        return None, None, "Error: pattern cannot be empty; provide a symbol or string."

    root = workspace_root.resolve()
    target = (root / args.directory).resolve()
    if root not in (target, *target.parents):
        return None, None, (
            f"Error: '{args.directory}' escapes the workspace. "
            "Use a workspace-relative folder like '.' or 'src'."
        )
    if not target.is_dir():
        dirs = sorted(p.name for p in root.iterdir() if p.is_dir() and not p.name.startswith("."))
        return None, None, (
            f"Error: directory '{args.directory}' not found. "
            f"Available top-level directories: {', '.join(dirs[:12])}. Use '.' for whole repo."
        )

    if args.mode == "regex":
        try:
            re.compile(args.pattern)
        except re.error as exc:
            return None, None, (
                f"Error: Invalid regex '{args.pattern}': {exc}. "
                "Escape special chars or switch to mode='literal'."
            )
    return args, target, None


SEARCH_CODE_TOOL = build_strict_tool(
    name="search_code",
    description=(
        "Search text contents of files in the workspace. Use for function definitions or "
        "error strings. Do NOT use to find files by filename (use find_files instead). "
        "Returns 'path:line: content' capped at max_results."
    ),
    model=SearchCodeArgs,
)
```

Notice what happens if the model passes `directory="backend"` when the repo actually uses `server`: instead of crashing with `ENOENT`, `validate_search_call()` returns the exact list of available top-level directories so the model corrects itself on the very next turn.

---

## 8. Key Takeaways & Quick Self-Check

- **Tool schemas are prompts:** LLMs read serialized JSON Schema as input tokens on every turn, so keep definitions compact and deterministically ordered.
- **Write micro-prompt descriptions:** State what the tool does, what it returns, when *not* to use it (pointing to sibling tools), and clear parameter conventions.
- **Use `strict: true` for syntax and types, never as your sole validator:** Constrained decoding guarantees schema-valid JSON, while harness code must still check semantic ranges and workspace boundaries.
- **Design for workflows, not raw database tables:** Prefer 5–15 cohesive, namespaced tools with enums and bounded outputs over 60+ overlapping endpoints.
- **Turn errors into recovery instructions:** Tell the model what failed, why, and what concrete call to try next.

### Quick Self-Check

**1. You enable `strict: true` on an `edit_file(path, start_line, end_line, new_text)` tool. Which bugs does `strict: true` prevent, and which must your harness code still catch?**
- A) Passing `"start_line": "ten"` instead of an integer
- B) Passing `"start_line": 120, "end_line": 50` (inverted range)
- C) Passing `"path": "../../.ssh/id_rsa"`
- D) Dropping the required `"new_text"` field
<details>
<summary>Show Answer</summary>
<code>strict: true</code> prevents <strong>A</strong> (wrong type) and <strong>D</strong> (missing required field) at the token-decoding layer. Your deterministic harness code must still catch <strong>B</strong> (semantic range violation) and <strong>C</strong> (path traversal outside workspace security boundary).
</details>

**2. Why does adding explicit *"Do NOT use this tool for X; use tool Y instead"* lines to tool descriptions improve agent accuracy so noticeably?**
<details>
<summary>Show Answer</summary>
Models often see multiple plausible tools for a task (e.g., <code>grep_code</code>, <code>find_files</code>, and <code>run_shell</code>). Negative guidance creates crisp decision boundaries right where the model weighs tool selection, preventing trial-and-error calls and routing straight to the optimal tool on the first try.
</details>

**3. What happens to prompt caching and token costs if you attach 80 uncurated MCP tools to every turn of a 25-turn coding session?**
<details>
<summary>Show Answer</summary>
Even with prompt caching, 80 schemas can occupy 15,000–30,000 tokens of context window space, reducing attention quality (more wrong-tool picks), accelerating context-window limits, and multiplying input costs whenever cache misses or TTL expirations occur. Consolidating tools, scoping them per subagent/mode, or using progressive disclosure (Chapter 12) keeps the active tool surface lean.
</details>

**4. Why is `"Error: directory 'app' not found. Available top-level directories: src, tests, scripts."` vastly better than `"Error: ENOENT"` for an agent tool?**
<details>
<summary>Show Answer</summary>
Because the tool output feeds directly back into the LLM's next reasoning step. A cryptic <code>ENOENT</code> forces the model to spend an extra turn listing the directory (or guessing blindly), whereas an actionable error with recovery hints lets the model self-correct immediately in one turn.
</details>

---

[← 02. Streaming & Event Parsing](./02-streaming-and-event-parsing.md) | [Table of Contents](../README.md) | [04. Parallel Tool Calling →](./04-parallel-tool-calling.md)
