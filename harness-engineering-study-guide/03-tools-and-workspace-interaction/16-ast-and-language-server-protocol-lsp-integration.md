> **Module 3: Tools & Workspace Interaction** | Prerequisites: Chapters 14–15 | Reading Time: ~13 min
>
> [← 15. Codebase Search (Ripgrep, Glob, Semantic Indexing)](./15-codebase-search-ripgrep-glob-semantic-indexing.md) | [Table of Contents](../README.md) | [17. Shell & PTY Session Management →](./17-shell-and-pty-session-management.md)

# 16. AST & Language Server Protocol (LSP) Integration

Text search (`read_file`, `glob`, `ripgrep`) still sees code as flat lines of plain text. Human engineers rely on **structural code intelligence** (**Abstract Syntax Trees / ASTs** and the **Language Server Protocol / LSP**) to jump to definitions, find exact semantic callers across aliased imports, and catch type errors in 150ms. This chapter shows how harnesses unlock that same superpower for agents.

---

## 1. The Simple Idea: `Ctrl+F` vs. Blueprint X-Ray vs. Senior Lawyer

Imagine editing 500 pages of legal contracts across 30 binders:
1. **Plain Text (`ripgrep`):** `Ctrl+F` for `"Party"` hits definitions, footnotes, *"birthday party"*, and unrelated binders.
2. **AST / Tree-sitter (Grammar X-Ray):** Instantly extracts a Table of Contents of every section/clause and flags an unclosed parenthesis in milliseconds.
3. **Language Server (LSP, Senior Lawyer):** Already knows every cross-reference across all 30 binders: *"Where is this exact term defined?"* (`goToDefinition`), *"Which clauses depend on THIS definition, not the same-named one in Binder 12?"* (`findReferences`), and *"Did my edit just introduce a contradiction?"* (`diagnostics`).

**What breaks without AST or LSP?** Common names (`close`, `render`, `save`) return hundreds of false positives; type errors aren't caught until a slow 30s shell build; large files can't be outlined structurally.

---

## 2. Why This Matters in a Real Agent Harness

- **Sub-second compiler feedback:** A warm LSP keeps the project's type graph in RAM and reports type errors in **100–500ms** right inside `edit_file`'s response (vs. 10–60s cold CLI builds).
- **Surgical symbol navigation:** `findReferences` returns only true callers of `Connection.close()`, even through aliased imports (`from db import Connection as DbConn`).
- **High-signal compression:** Tree-sitter AST outlines shrink a 1,000-line file into ~40 lines of signatures + line ranges.

---

## 3. The Big Picture

**Tree-sitter** runs fast and stateless in-process, while a **Language Server** runs as a persistent child process speaking **JSON-RPC 2.0** over `stdio`:

```mermaid
sequenceDiagram
    participant LLM as LLM
    participant Harness as Agent Harness
    participant TS as Tree-sitter (In-Process AST)
    participant LSP as Language Server (e.g. pyright / vtsls)

    Note over Harness,LSP: Startup (Lazy on first .py / .ts file)
    Harness->>LSP: JSON-RPC initialize(rootUri, capabilities)
    LSP-->>Harness: ServerCapabilities (definition, references, diagnostics)
    Harness->>LSP: notification initialized

    Note over LLM,LSP: 1. Structural Exploration
    LLM->>Harness: outline_file("src/billing.py")
    Harness->>TS: Parse AST -> extract classes & function signatures
    TS-->>Harness: Compact symbol map (lines 1-600 in 25 lines)
    Harness-->>LLM: Return outline

    Note over LLM,LSP: 2. Edit + Real-Time Diagnostic Feedback Loop
    LLM->>Harness: edit_file("src/billing.py", old, new)
    Harness->>Harness: Atomic write to disk
    Harness->>LSP: notification textDocument/didOpen or didChange
    LSP-->>Harness: notification textDocument/publishDiagnostics (errors/warnings)
    Harness->>Harness: Wait debounce (150ms, max 3s) & filter new errors
    Harness-->>LLM: "Edit applied + 1 Error at line 48: Argument of type 'str' not assignable to 'int'"
    LLM->>Harness: edit_file("src/billing.py", fix_old, fix_new)
```

---

## 4. Deep Dive

### 4.1 Why Text Search Isn't Enough

Consider renaming `Connection.close(force: bool)` when another class `ModalDialog` also defines `close()`:

```python
from db import Connection as DbConn

conn = DbConn()
conn.close(True)     # Real caller of Connection.close
dialog.close()       # Unrelated ModalDialog.close
# Remember to close() it  -> plain comment
```

`ripgrep` for `close` returns `dialog.close()`, comments, and dozens of false hits while failing to trace the aliased import `Connection as DbConn`. LSP `findReferences` uses the language's scope and type resolver to return only the true callers with 100% precision.

---

### 4.2 Abstract Syntax Trees (ASTs) and Tree-sitter

An **AST** represents code as a grammatical tree (`FunctionDef` → `Parameters` + `Block` → `ReturnStatement` → `BinaryExpression`):

```mermaid
flowchart TD
    Fn["FunctionDef (name='add', lines 1–2)"]
    Params["Parameters"]
    IdA1["Identifier ('a')"]
    IdB1["Identifier ('b')"]
    Blk["Block"]
    Ret["ReturnStatement"]
    Bin["BinaryExpression (op='+')"]
    IdA2["Identifier ('a')"]
    IdB2["Identifier ('b')"]

    Fn --> Params
    Params --> IdA1
    Params --> IdB1
    Fn --> Blk --> Ret --> Bin
    Bin --> IdA2
    Bin --> IdB2
```

**Why Tree-sitter is standard across harnesses:** One C/Rust engine supporting 100+ language grammars that is (1) **error-tolerant** (parses half-edited files, marking only broken nodes as `ERROR`), (2) **sub-ms incremental**, and (3) **queryable via `.scm` S-expressions**.

**Three high-leverage AST uses:**
1. **File Outlines & PageRank Repo Maps:** Print top-level signatures + line ranges without bodies; **Aider's Repo Map** goes further by extracting definitions & references with Tree-sitter, running **personalized PageRank** weighted to active files, and packing top signatures into a fixed token budget.
2. **AST Code Chunking:** Split functions/classes cleanly for semantic indexing (Ch. 15).
3. **Instant Pre-Save Syntax Guard:** Catch unclosed brackets or broken indentation immediately via `ERROR`/`MISSING` nodes even with no LSP installed.

---

### 4.3 How LSP Works Under the Hood

LSP reduces $M \text{ editors} \times N \text{ languages}$ into $M + N$: your harness acts as an **LSP Client** talking **JSON-RPC 2.0** over `stdio` framed with HTTP-style `Content-Length: <N>\r\n\r\n<json>` headers across three message types (**Request** with `id`, **Response** matching `id`, one-way **Notification** without `id`).

| Agent Capability | LSP Method | What It Gives the LLM |
| :--- | :--- | :--- |
| **Go to Definition** | `textDocument/definition` | Exact file + line/col where a symbol is defined. |
| **Find References** | `textDocument/references` | Every semantic usage across the workspace. |
| **Hover / Type Info** | `textDocument/hover` | Inferred type signature + docstring. |
| **File Outline** | `textDocument/documentSymbol` | Hierarchical classes, methods, and symbols. |
| **Workspace Symbols** | `workspace/symbol` | Fuzzy symbol-definition lookup across the repo. |
| **Live Diagnostics** | `textDocument/publishDiagnostics` (push) / `textDocument/diagnostic` (pull, LSP 3.17) | Type/compiler errors & warnings with exact ranges and codes. |

> **Critical Indexing Gotcha (0-Based Lines + UTF-16 Columns):** Human/`read_file` lines are **1-based**, while LSP lines are **0-based** (`line: 0` = line 1) and `character` counts **UTF-16 code units** (so `🚀` has length 2 in UTF-16, not 1 Python char!). Always translate coordinates inside the harness so the LLM never does off-by-one math.

---

### 4.4 Automatic Post-Edit Diagnostics Loop

Wire LSP diagnostics directly onto the end of `edit_file`/`write_file` (don't wait for the model to remember a separate tool):
1. **Sync the file (`touchFile`):** Send `textDocument/didOpen` (`version: 1`) on first touch, or increment monotonic `version` with `didChange` (+ `didSave`, which `gopls`/`rust-analyzer` use for full cross-file checks).
2. **Wait with debounce + hard cap:** `publishDiagnostics` arrives asynchronously (and servers like TS emit syntax errors before type errors ~80ms later). Wait for a fresh notification with a short **150ms debounce** and a **2.5–3.0s hard timeout** (or issue pull `textDocument/diagnostic` on LSP 3.17).
3. **Filter ruthlessly:** Default to `Severity = 1 (Error)` (drop Info/Hint noise), diff against pre-edit diagnostics so **newly introduced errors** appear first, and cap at ~10–20 errors per file.

---

### 4.5 Warm-Up, Polyglot Monorepos & Resource Reality

| Challenge | Naive Failure | Production Solution |
| :--- | :--- | :--- |
| **Cold-Start Warm-Up** | `rust-analyzer`/`jdtls` takes 10–45s to index; early `findReferences` returns empty `[]`! | Track `$/progress` (`workDoneProgress`); warn the LLM *"LSP still indexing (45%)"* instead of returning misleading `[]`. |
| **Polyglot Monorepos** | Launching Python + TS + Go + Rust servers at startup burns 4–8 GB RAM needlessly. | **Lazy spawning:** Start a language server only when the agent first touches a matching extension. |
| **Monorepo Sub-Roots** | One server at `/` misses `packages/web/tsconfig.json`. | Walk upward to nearest project root marker (`pyproject.toml`, `tsconfig.json`, `go.mod`, `Cargo.toml`) and key by `(language_id, project_root)`. |
| **RAM Bloat & Zombies** | Idle servers eat 6 GB RAM or linger after exit. | Idle-evict after 10–15 min; send `shutdown` + `exit` on close and bind to a session process group (Ch. 17). |
| **Missing Binaries / Crashes** | Missing `gopls` or broken config crashes the harness. | Restart with bounded backoff (2–3 tries) and degrade gracefully to Tree-sitter + `ripgrep`. |

---

## 5. How Real Harnesses Do It

- **Aider:** Uses embedded Tree-sitter `.scm` tag queries cached in SQLite + personalized PageRank to pack top structural signatures into a token-budgeted Repo Map with zero LSP setup.
- **OpenCode:** Lazily spawns configured LSPs (`pyright`, `tsgo`/`typescript-language-server`, `gopls`, `rust-analyzer`) and runs `touchFile` + `waitForDiagnostics` (150ms debounce, 3s cap) inside edits.
- **Claude Code:** Connects local LSPs via official code-intelligence plugins (`pyright-lsp`, `typescript-lsp`, `gopls-lsp`, `rust-analyzer-lsp`) and falls back cleanly to `ripgrep`/`glob` in sandboxes without binaries.
- **IDE-Native Agents (Cursor, Windsurf, Copilot):** Query the editor's already-warm LSP host directly (`vscode.languages.getDiagnostics`, reference providers) for zero cold-start latency and shared RAM.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Passing 1-based lines or Python char offsets straight to LSP | Translate via dedicated `to_lsp_position` / `from_lsp_position` helpers with UTF-16 unit tests. |
| Returning `[]` from `findReferences` while LSP is indexing | Monitor `$/progress` and explicitly warn the model when the server is still warming up. |
| Flooding `edit_file` output with 80 pre-existing lint warnings | Filter to `Severity=1 (Error)` by default, prioritize newly introduced errors, and cap count. |
| Sending `didChange` with stale `version` or without `didOpen` | Maintain a strict per-URI document state machine (`closed` → `open(1)` → `open(N+1)`). |
| Launching `pyright` outside `.venv` (50 fake missing-import errors) | Detect `.venv`/`node_modules` and pass interpreter paths via `initializationOptions` / `didChangeConfiguration`. |

---

## 7. Build It Yourself: Mini-Lab

Below is a zero-dependency **Python** blueprint covering both halves of this chapter: (1) AST outline + instant syntax validation via `ast.parse` (the pattern Tree-sitter generalizes across 100+ languages), and (2) LSP `Content-Length` JSON-RPC framing, UTF-16 coordinate conversion, and diff-aware post-edit diagnostic filtering.

```python
from __future__ import annotations

import ast
import io
import json
from dataclasses import dataclass


# 1. AST Outline & Instant Syntax Check (pattern generalized by Tree-sitter)
def ast_outline_python(source: str) -> str:
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        return f"SyntaxError at line {exc.lineno}, col {exc.offset}: {exc.msg}"

    lines: list[str] = []
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            lines.append(f"class {node.name}  [lines {node.lineno}-{node.end_lineno}]")
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    kw = "async def" if isinstance(item, ast.AsyncFunctionDef) else "def"
                    args = ", ".join(a.arg for a in item.args.args)
                    lines.append(f"  {kw} {item.name}({args})  [lines {item.lineno}-{item.end_lineno}]")
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            kw = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
            args = ", ".join(a.arg for a in node.args.args)
            lines.append(f"{kw} {node.name}({args})  [lines {node.lineno}-{node.end_lineno}]")
    return "\n".join(lines) or "(no top-level classes or functions)"


# 2. LSP JSON-RPC Content-Length Framing & UTF-16 Coordinate Conversion
def encode_lsp_message(payload: dict) -> bytes:
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body


def read_lsp_message(stream: io.BufferedIOBase) -> dict | None:
    content_length: int | None = None
    while True:
        line = stream.readline()
        if not line:
            return None
        if line in (b"\r\n", b"\n"):
            break
        key, _, val = line.decode("ascii").partition(":")
        if key.strip().lower() == "content-length":
            content_length = int(val.strip())
    if content_length is None:
        raise ValueError("Missing Content-Length header in LSP frame")
    return json.loads(stream.read(content_length).decode("utf-8"))


def to_lsp_position(line_1based: int, col_1based: int, line_text: str) -> dict[str, int]:
    """Translate 1-based human/LLM coords to 0-based LSP line + UTF-16 column offset."""
    prefix = line_text[: max(0, col_1based - 1)]
    return {"line": max(0, line_1based - 1), "character": len(prefix.encode("utf-16-le")) // 2}


# 3. Diff-Aware Post-Edit Diagnostic Formatting
@dataclass(frozen=True)
class Diagnostic:
    line_1based: int
    col_1based: int
    severity: int  # 1=Error, 2=Warning, 3=Info, 4=Hint
    code: str
    message: str


def parse_publish_diagnostics(notification: dict) -> list[Diagnostic]:
    out: list[Diagnostic] = []
    for d in notification.get("params", {}).get("diagnostics", []):
        s = d["range"]["start"]
        out.append(Diagnostic(s["line"] + 1, s["character"] + 1, int(d.get("severity", 1)), str(d.get("code", "")), d.get("message", "").strip()))
    return out


def format_diagnostics_for_llm(
    file_path: str, before: list[Diagnostic], after: list[Diagnostic], max_errors: int = 10
) -> str:
    errors_after = [d for d in after if d.severity == 1]
    if not errors_after:
        return f"LSP Diagnostics ({file_path}): 0 errors."
    before_keys = {(d.code, d.message) for d in before if d.severity == 1}
    new_errs = [d for d in errors_after if (d.code, d.message) not in before_keys]
    ordered = new_errs + [d for d in errors_after if d not in new_errs]
    lines = [f"LSP Diagnostics ({file_path}: {len(errors_after)} error(s), {len(new_errs)} new):"]
    for d in ordered[:max_errors]:
        tag = f" {d.code}" if d.code else ""
        mark = " [NEW]" if d in new_errs else ""
        lines.append(f"  Line {d.line_1based}:{d.col_1based} [error{tag}]{mark} {d.message}")
    if len(ordered) > max_errors:
        lines.append(f"  ... (+{len(ordered) - max_errors} more errors omitted)")
    return "\n".join(lines)
```

Notice how `to_lsp_position` handles an emoji like `🚀`: Python counts it as 1 character, while UTF-16 counts 2 code units (`len(prefix.encode("utf-16-le")) // 2`), preventing subtle column drift.

---

## 8. Key Takeaways & Quick Self-Check

- **Text search cannot understand scope or types:** Method collisions, aliased imports, and type errors require AST and LSP intelligence.
- **Tree-sitter gives fast zero-setup structure:** Power file outlines, PageRank repo maps, AST chunking, and instant syntax checks even on broken files.
- **LSP connects your harness to real compilers:** Speak JSON-RPC 2.0 (`Content-Length`) over `stdio` for definitions, references, hover, and live diagnostics, translating 1-based coords to 0-based UTF-16.
- **Automate post-edit diagnostics:** Push `didOpen`/`didChange`/`didSave`, wait with debounce + hard timeout (~150ms / 3s), and surface newly introduced errors inside `edit_file`.
- **Manage LSP resources carefully:** Spawn lazily per `(language, project_root)`, report warm-up progress honestly, evict idle servers, and degrade gracefully when binaries are missing.

### Quick Self-Check

1. **What is the key difference between what Tree-sitter (AST) can tell an agent versus what a Language Server (LSP) can tell an agent?**
   <details>
   <summary>Show Answer</summary>
   Tree-sitter parses single-file <em>syntax</em> super fast (outlines, AST chunking, syntax errors) without resolving cross-file types or imports. An LSP runs the language's semantic analyzer and type checker across the whole project for <code>goToDefinition</code>, <code>findReferences</code>, inferred <code>hover</code> types, and type-mismatch diagnostics.
   </details>

2. **Why does a harness like OpenCode use both a short debounce (e.g., 150ms) and a hard timeout (e.g., 3s) after sending `didChange`?**
   <details>
   <summary>Show Answer</summary>
   LSPs compute diagnostics asynchronously, often emitting syntax errors first and type errors 50–150ms later. Reading immediately causes stale results, while waiting indefinitely hangs on large workspaces; debounce + hard cap balances accuracy with responsiveness.
   </details>

3. **Why is returning an empty `[]` from `findReferences` dangerous while `rust-analyzer` is still warming up?**
   <details>
   <summary>Show Answer</summary>
   Seeing 0 references tricks the agent into thinking a function is dead code and deleting or breaking real callers. Track <code>$/progress</code> and explicitly inform the LLM when the server is still indexing.
   </details>

4. **Why should a multi-language harness spawn language servers *lazily* per `(language, project_root)` instead of launching all installed servers at startup?**
   <details>
   <summary>Show Answer</summary>
   Language servers can consume 1–4 GB of RAM each and spike CPU on startup. Lazy spawning saves memory for unused languages, while keying by project root ensures monorepo sub-packages load their own <code>pyproject.toml</code> or <code>tsconfig.json</code>.
   </details>

---

[← 15. Codebase Search (Ripgrep, Glob, Semantic Indexing)](./15-codebase-search-ripgrep-glob-semantic-indexing.md) | [Table of Contents](../README.md) | [17. Shell & PTY Session Management →](./17-shell-and-pty-session-management.md)
