> **Module 3: Tools & Workspace Interaction** | Prerequisites: Chapter 14 | Reading Time: ~12 min
>
> [← 14. File Reading, Patching & Diff Application](./14-file-reading-patching-and-diff-application.md) | [Table of Contents](../README.md) | [16. AST & Language Server Protocol (LSP) Integration →](./16-ast-and-language-server-protocol-lsp-integration.md)

# 15. Codebase Search (Ripgrep, Glob, Semantic Indexing)

Before reading or patching a single line, an agent must answer: **out of 12,000 files, which three actually matter right now?** Navigation accounts for **40%–60% of all tool calls** in coding sessions. This chapter covers `glob`, `ripgrep`, semantic/hybrid vector search, why many top harnesses favor live agentic search over heavy vector DBs, and how to format hits for LLM token budgets.

---

## 1. The Simple Idea: Three Ways to Navigate a 50,000-Book Library

1. **Floor Map & Call-Number Catalog (`glob`):** Scan filenames and paths (`Baking/Bread/*.recipe`) without opening any books.
2. **Superhuman `Ctrl+F` (`ripgrep`):** Scan printed text across thousands of books in ~40ms for exact strings or regexes (`StarterTempError`), seeing books shelved two seconds ago with zero lag.
3. **Conceptual Research Librarian (Semantic / Vector Search):** Understand meaning even with zero keyword overlap (*"dough won't rise in cold kitchens"* → *"ambient temperature sluggish yeast recovery"*).

**What breaks without solid search?** Ignoring `.gitignore` pulls 40,000 hits from `node_modules/` and `.git/`; missing line caps let one hit in `dist/bundle.min.js` dump 150k tokens; silent truncation tricks an agent into updating 50 of 300 callers and shipping a broken refactor.

---

## 2. Why This Matters in a Real Agent Harness

- **Speed & turn count:** Two parallel `glob` + `grep` calls (<100ms) replace 12 slow sequential directory listings.
- **Refactor recall:** Deterministic lexical search gives 100% recall on literal symbols (when truncation banners are explicit).
- **Context efficiency:** Grouping hits by file, scouting via `files_with_matches`, and clamping long lines cut search tokens **70%–90%**.
- **Zero staleness:** Live disk search reflects edits the instant they happen.

---

## 3. The Big Picture

Modern harnesses choose between (or combine) **Live Agentic Search** and **Pre-Built Hybrid Semantic Indexing**:

```mermaid
flowchart LR
    Query["Agent Need: Find relevant code"] --> PathA["Live Agentic Search (Zero Index)"]
    Query --> PathB["Pre-Built Semantic / Hybrid Index"]

    subgraph Live["Live Filesystem Pipeline (Claude Code, Codex CLI)"]
        direction TB
        PathA --> Glob["glob: file path patterns + .gitignore"]
        PathA --> RG["ripgrep: SIMD regex / literal scan"]
        Glob --> LiveOut["Live disk truth (0ms staleness)"]
        RG --> LiveOut
    end

    subgraph Indexed["Indexed Retrieval Pipeline (Cursor, Enterprise Search)"]
        direction TB
        PathB --> Sync["Merkle Tree diff -> AST chunking"]
        Sync --> Vec["Vector Index (Embeddings / meaning)"]
        Sync --> Lex["Sparse Index (BM25 / Trigram)"]
        Vec --> RRF["Hybrid Fusion (RRF Reranking)"]
        Lex --> RRF
    end

    LiveOut --> Format["Deduplicate, Rank, Cap & Format for LLM"]
    RRF --> Format
    Format --> Context["Compact Result in Context Window"]
```

---

## 4. Deep Dive

### 4.1 File Discovery (`glob`)

Globs use intuitive wildcards (`*.py`, `src/**/*.ts`, `**/*test*.{js,ts}`, `docs/chapter-??.md`). Make a production `glob` tool strong with four rules:
1. **Automatic ignore rules:** Honor `.gitignore`, `.ignore`, and global git excludes, plus a built-in fallback ignore set (`.git`, `node_modules`, `dist`, `build`, `.next`, `target`, `__pycache__`, `.venv`, `vendor`) for non-git directories.
2. **Sort by recency (`mtime` descending):** When capping at 100 of 5,000 files, newest-first (or shortest path) surfaces actively edited code rather than `a_legacy_module/`.
3. **Optional `path` scoping:** Lets the model narrow monorepos (`path="packages/billing"`) cleanly.
4. **Explicit caps:** Cap at ~100–200 paths and print `"Showing 100 of 1,420 files; narrow with path or pattern."`

---

### 4.2 Lexical Search with `ripgrep` (`rg`)

Shell out to **`ripgrep` (`rg`)** (or Rust's `ignore` + `grep` crates) instead of slow `os.walk` loops: `rg` uses SIMD instructions, multi-core traversal, nested `.gitignore` compliance, and automatic binary skipping.

| Capability | `rg` Flag | Why the Agent Needs It |
| :--- | :--- | :--- |
| **Regex vs. Fixed String** | *(default)* / `-F` | `-F` avoids regex errors when searching literal syntax like `arr[0]` or `user.get_id()`. |
| **Output Mode** | `-l`, `-c`, or content | Scouting with `files_with_matches` (`-l`) uses ~10× fewer tokens than dumping 500 lines. |
| **Context Lines** | `-C 2` (`-A`/`-B`) | Shows surrounding lines so the model spots definitions vs. comments without calling `read_file`. |
| **File Filters** | `-g '*.py'`, `-g '!*.test.py'` | Focuses on source files and skips tests/snapshots/lockfiles. |
| **Case Sensitivity** | `-i` / `-S` (smart case) | `-S` stays case-insensitive for lowercase queries (`auth_token`) and exact when uppercase appears (`AuthToken`). |
| **Minified-Line Armor** | `--max-columns 300` | Stops a 500 KB single-line bundle from flooding stdout. |
| **Structured Parsing** | `--json` | Emits NDJSON (`begin`, `match`, `context`, `end`) immune to colons (`:`) or Unicode in paths. |

---

### 4.3 Semantic / Vector Code Search & Hybrid Retrieval (RRF)

When a developer asks an unfamiliar 80k-file repo *"Where do we retry failed credit card charges?"* but the code uses `MerchantSettlementJob` and `reattempt_capture`, semantic search bridges the vocabulary gap in four pieces:
1. **AST Chunking:** Use Tree-sitter (Ch. 16) to split along function/class boundaries (~200–500 tokens) with file path + enclosing class prepended, instead of blindly slicing functions in half.
2. **Embeddings & Vector Search:** Embed chunks into vectors (1,024–1,536 floats) and retrieve nearest neighbors by cosine similarity (Turbopuffer, Qdrant, pgvector, local HNSW).
3. **Incremental Sync via Merkle Trees:** Hash files as leaves and directories as parent hashes; when one file changes, only its root-to-leaf branch changes, pinpointing modified files in milliseconds without re-embedding 50,000 files.
4. **Hybrid Search (BM25 + Vector + Reciprocal Rank Fusion):** Pure vectors confuse `ERR_4091` with `ERR_4092`, while pure BM25 misses synonyms. Run both and merge ranks with **RRF** (scale-free, no score calibration needed, $k = 60$):

   $$\text{RRF\_score}(d) = \sum_{r \in \{\text{BM25}, \text{Vector}\}} \frac{1}{k + \text{rank}_r(d)}$$

---

### 4.4 Why Harnesses Often Prefer Live Agentic `ripgrep` + `glob` Over Vector Indexes

An LLM in a loop is not a one-shot search bar: if `grep("credit_card")` returns 0 hits, it pivots to `glob("**/*pay*")` → `grep("backoff", path="src/billing/")` in <100ms.

| Dimension | Live Agentic `ripgrep` + `glob` | Pre-Built Semantic / Hybrid Index |
| :--- | :--- | :--- |
| **Freshness** | **100% live** (0ms lag after edits/checkouts) | Eventual consistency until re-sync finishes |
| **Exactness & Recall** | **100% exact** for literal symbols | Approximate; can miss exact references |
| **Infra & Privacy** | **Zero infra; local-only** | File watchers, Merkle sync, embedding bills & upload care |
| **Conceptual Queries** | 2–4 fast exploratory turns | **Instant (1 call)** on unfamiliar codebases |
| **100k+ File Monorepos** | Unscoped disk scans slow down (pair with trigram index like Zoekt) | Sub-second once indexed |

> **Pragmatic Rule:** Start every harness with `glob` + `ripgrep` (+ AST/LSP in Ch. 16). Layer semantic indexing only for massive unfamiliar monorepos (50k+ files).

---

### 4.5 Ranking, Deduplication & LLM-Optimized Formatting

Group matches under one file header (`## path (N matches)` + indented `line: text`) instead of repeating long relative paths on every line (~40% fewer tokens), and apply five formatting rules:
1. **Group by file path** and **rank highest-signal files first** (source > tests/fixtures, newest `mtime` first, definitions `def`/`class`/`export` > call sites).
2. **Cap both per-file and globally** (e.g., 5–10 hits/file, 30–100 total) with per-file overflow notes (`+390 more matches in this file`).
3. **Merge overlapping context windows** (lines 42 & 44 with `-C 2` merge into one 40–46 block instead of repeating lines).
4. **Always emit an explicit truncation footer:** `[Truncated: showing 50 of 284 matches across 37 files. Narrow with path, glob, or files_with_matches.]`

---

## 5. How Real Harnesses Do It

- **Claude Code:** Skips vector DBs completely in favor of `mtime`-sorted `Glob` and `ripgrep`-backed `Grep` defaulting to `files_with_matches` for zero-staleness, token-lean scouting.
- **Cursor:** Uses AST-chunked (~500-token) hybrid semantic search synced incrementally via Merkle trees to Turbopuffer, paired with exact lexical search.
- **OpenAI Codex CLI & OpenCode:** Bundle `.gitignore`-aware `ripgrep` + `glob` with binary skipping, line-length clamps, and explicit result caps.
- **Enterprise Monorepo Harnesses (e.g., Sourcegraph Cody):** Pair a pre-built **trigram inverted index** (like **Zoekt**) with semantic embeddings and code-graph ranking for million-file repos.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Matching a 1.2 MB single-line `app.min.js` bundle | Pass `--max-columns 300`, clamp lines in wrapper, and skip `*.min.js`/`*.min.css`/lockfiles by default. |
| Unescaped regex syntax (`config["db.host"]`) fails `rg` | Expose `fixed_strings=True` (`-F`), and on regex error (exit 2) suggest `-F` or auto-fallback with notice. |
| Silent truncation at 50 of 138 refactor callers | Count total hits and always emit an unmissable truncation banner. |
| `--hidden` searching `.git/objects` and returning deleted code | Explicitly exclude `.git/` (`-g '!.git/'`) even when including dotfiles like `.github/`. |
| Acting on stale vector hits right after a rename | Verify semantic hits with live `read_file` and confirm exact callers with live `ripgrep`. |

---

## 7. Build It Yourself: Mini-Lab

Below is a runnable **Python** search engine implementing `glob_files` (pruned ignores + newest-first sorting + cap footer), `grep_workspace` (`rg --json` with pure-Python fallback, grouped file output, non-test ranking, per-file/global caps, and line clamping), and `rrf_fuse` (Reciprocal Rank Fusion).

```python
from __future__ import annotations

import fnmatch
import json
import os
import re
import shutil
import subprocess
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

DEFAULT_IGNORES = {".git", "node_modules", "dist", "build", "__pycache__", ".venv", "venv", "target", ".next"}


def glob_files(workspace: Path, pattern: str = "**/*", max_results: int = 100) -> str:
    """Discover files ignoring build/vendor dirs, sorted newest-modified first."""
    matches: list[tuple[float, str]] = []
    for root, dirs, files in os.walk(workspace):
        dirs[:] = [d for d in dirs if d not in DEFAULT_IGNORES]
        for fname in files:
            full = Path(root) / fname
            rel = full.relative_to(workspace).as_posix()
            # Production harnesses use gitignore-aware matchers (e.g., pathspec or `rg --files -g`).
            if fnmatch.fnmatch(rel, pattern) or (pattern.startswith("**/") and fnmatch.fnmatch(rel, pattern[3:])):
                try:
                    matches.append((full.stat().st_mtime, rel))
                except OSError:
                    continue
    matches.sort(key=lambda item: (-item[0], item[1]))
    shown = [rel for _, rel in matches[:max_results]]
    header = f"Glob '{pattern}': showing {len(shown)} of {len(matches)} files (newest first)"
    body = "\n".join(shown) if shown else "(no files matched)"
    footer = f"\n[Truncated: {len(matches) - max_results} more files. Narrow path or pattern.]" if len(matches) > max_results else ""
    return f"{header}\n{body}{footer}"


@dataclass
class GrepHit:
    file: str
    line_num: int
    text: str


def _run_search_hits(workspace: Path, pattern: str, fixed_strings: bool = False) -> list[GrepHit]:
    """Use ripgrep --json when installed; otherwise fall back to pure Python."""
    if rg_bin := shutil.which("rg"):
        cmd = [rg_bin, "--json", "--max-columns", "300", "-g", "!.git/"]
        if fixed_strings:
            cmd.append("-F")
        proc = subprocess.run([*cmd, pattern, str(workspace)], capture_output=True, text=True, check=False)
        hits: list[GrepHit] = []
        for raw in proc.stdout.splitlines():
            ev = json.loads(raw)
            if ev.get("type") == "match":
                d = ev["data"]
                rel = Path(d["path"]["text"]).resolve().relative_to(workspace.resolve()).as_posix()
                hits.append(GrepHit(rel, d["line_number"], d["lines"]["text"].rstrip("\r\n")))
        return hits

    regex = re.compile(re.escape(pattern) if fixed_strings else pattern)
    hits = []
    for root, dirs, files in os.walk(workspace):
        dirs[:] = [d for d in dirs if d not in DEFAULT_IGNORES]
        for fname in files:
            full = Path(root) / fname
            try:
                raw = full.read_bytes()
                if b"\x00" in raw[:4096]:
                    continue
                text = raw.decode("utf-8", errors="strict")
            except (OSError, UnicodeDecodeError):
                continue
            rel = full.relative_to(workspace).as_posix()
            for idx, line in enumerate(text.splitlines(), 1):
                if regex.search(line):
                    hits.append(GrepHit(rel, idx, line))
    return hits


def grep_workspace(
    workspace: Path,
    pattern: str,
    fixed_strings: bool = False,
    max_per_file: int = 5,
    max_total: int = 30,
    max_line_chars: int = 240,
) -> str:
    """Group matches by file, rank source ahead of tests, clamp lines, and show overflow counts."""
    hits = _run_search_hits(workspace, pattern, fixed_strings)
    if not hits:
        return f"Search '{pattern}': 0 matches."

    grouped: dict[str, list[GrepHit]] = defaultdict(list)
    for h in hits:
        grouped[h.file].append(h)

    def rank_key(rel: str) -> tuple[int, float, str]:
        is_test = 1 if ("test" in rel.lower() or "spec" in rel.lower()) else 0
        return (is_test, -(workspace / rel).stat().st_mtime, rel)

    ranked_files = sorted(grouped.keys(), key=rank_key)
    out = [f"Search '{pattern}': {len(hits)} total match(es) across {len(ranked_files)} file(s)"]
    shown = 0
    for rel in ranked_files:
        if shown >= max_total:
            break
        fhits = grouped[rel]
        out.append(f"\n## {rel} ({len(fhits)} match(es))")
        for h in fhits[:max_per_file]:
            if shown >= max_total:
                break
            txt = f"{h.text[:max_line_chars]} ... [truncated]" if len(h.text) > max_line_chars else h.text
            out.append(f"  {h.line_num:>4}: {txt}")
            shown += 1
        if len(fhits) > max_per_file:
            out.append(f"  ... (+{len(fhits) - max_per_file} more matches in {rel})")

    if shown < len(hits):
        out.append(f"\n[Truncated: showing {shown} of {len(hits)} matches. Narrow path/glob or use files_with_matches.]")
    return "\n".join(out)


def rrf_fuse(ranked_lists: list[list[str]], k: int = 60) -> list[tuple[str, float]]:
    """Combine lexical (BM25) and semantic (Vector) rankings via Reciprocal Rank Fusion."""
    scores: dict[str, float] = defaultdict(float)
    for results in ranked_lists:
        for rank, doc_id in enumerate(results, start=1):
            scores[doc_id] += 1.0 / (k + rank)
    return sorted(scores.items(), key=lambda item: -item[1])
```

---

## 8. Key Takeaways & Quick Self-Check

- **Make `glob` + `ripgrep` your bedrock:** Honor `.gitignore`, skip `node_modules`/`.git`/build dirs, sort newest-first, and expose `-F` and `files_with_matches`.
- **Protect context ruthlessly:** Clamp long lines against minified bundles, group hits by file, cap per-file and globally, and always emit truncation banners.
- **Know semantic & hybrid mechanics:** AST chunking + embeddings bridge vocabulary gaps, Merkle trees sync incrementally in ms, and RRF cleanly blends BM25 + vector ranks.
- **Prefer live search until scale demands an index:** Zero staleness, zero infra cost, local privacy, and 100% lexical recall make live agentic search the winning default.

### Quick Self-Check

1. **Why is returning a `files_with_matches` mode (like `rg -l`) so valuable as a first-step search option?**
   <details>
   <summary>Show Answer</summary>
   Dumping every matching line across dozens of files burns thousands of context tokens. Returning just matching file paths (or match counts) shows the blast radius cheaply so the agent targets only the 2–3 relevant files next.
   </details>

2. **How does a Merkle tree help a semantic indexer like Cursor stay fast when one file changes in a 50,000-file repo?**
   <details>
   <summary>Show Answer</summary>
   Each file hashes as a leaf and each folder hashes its children up to a root hash. Editing one file alters only hashes along its root-to-leaf branch, letting the client pinpoint and re-embed only that modified file in milliseconds.
   </details>

3. **Why does Reciprocal Rank Fusion (RRF) beat adding raw BM25 scores and vector cosine similarities directly?**
   <details>
   <summary>Show Answer</summary>
   BM25 scores are unbounded (0 to 40+) while cosine similarity sits in [-1, 1], so adding raw scores lets BM25 dominate without brittle tuning. RRF uses only 1-based ranks (<code>1 / (k + rank)</code>), making fusion scale-free and robust.
   </details>

4. **What goes wrong if `grep` silently truncates at 50 matches without stating how many were omitted?**
   <details>
   <summary>Show Answer</summary>
   The LLM assumes it saw every occurrence in the repo, updates those 50 call sites during a refactor, and silently leaves the remaining callers broken.
   </details>

---

[← 14. File Reading, Patching & Diff Application](./14-file-reading-patching-and-diff-application.md) | [Table of Contents](../README.md) | [16. AST & Language Server Protocol (LSP) Integration →](./16-ast-and-language-server-protocol-lsp-integration.md)
