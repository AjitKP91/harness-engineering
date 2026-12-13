> **Module 3: Tools & Workspace Interaction** | Prerequisites: Modules 1–2 | Reading Time: ~10 min
>
> [← 13. Short-Term vs. Long-Term Memory](../02-context-and-memory/13-short-term-vs-long-term-memory.md) | [Table of Contents](../README.md) | [15. Codebase Search (Ripgrep, Glob, Semantic Indexing) →](./15-codebase-search-ripgrep-glob-semantic-indexing.md)

# 14. File Reading, Patching & Diff Application

File reading and editing look trivial because every language has `open()` and `write()`, yet **file I/O breaks more coding agents quietly than almost any other layer**. A clumsy reader floods the context window; a sloppy editor corrupts line endings, overwrites unsaved human edits, invites lazy placeholders (`// ... rest of file ...`), or traps the model in a 5-turn retry spiral over one missing space.

---

## 1. The Simple Idea: Numbered Pages + Surgical Sticky Notes

Imagine fixing one typo on page 214 of a 400-page manuscript with an editor in another room:
1. **Whole-Book Rewrite:** Slide all 400 pages under the door and wait hours while they retype everything (and lazily write *"(keep rest of chapter 12 the same)"*).
2. **Blind Line-Number Note:** Slide page 214 without line numbers; they guess *"delete line 17"* and miscount by two lines.
3. **Numbered Slice + Exact Sticky Note:** Slide only pages 213–215 with line numbers (`214:1`). They reply with an exact find-and-replace snippet; before applying, you verify it appears **exactly once** and nobody else edited the page while they thought.

**What breaks without careful file I/O?** Dumping giant files floods context; whole-file rewrites waste slow output tokens and invite deletions; unchecked writes corrupt uncommitted work on crashes or external edits; vague errors (`"Edit failed"`) trigger blind guessing.

---

## 2. Why This Matters in a Real Agent Harness

- **Output token cost & latency:** Output tokens cost **3–5× more** than input tokens and stream slowly (40–120 tok/s). Patching 3 lines in a 600-line file takes ~2s / ~80 tokens vs. ~45s / thousands of tokens for a rewrite.
- **Edit accuracy & laziness:** Benchmarks (notably Aider's) proved changing only the edit format can double or triple the exact same model's coding pass rate.
- **Workspace data integrity:** Non-atomic writes on `Ctrl+C` or stale overwrites of IDE/linter changes permanently destroy user trust.
- **One-turn self-correction:** Informative edit error messages turn whitespace slips into >90% next-turn recoveries instead of doom loops (Ch. 05).

---

## 3. The Big Picture

Almost every step of a safe read-and-patch cycle is **deterministic harness code** (zero extra LLM calls):

```mermaid
flowchart TD
    LLM["LLM calls read_file(path, offset, limit)"] --> ReadGuard["Check path safety & binary detection"]
    ReadGuard --> Paginate["Read slice, truncate long lines, prepend line numbers"]
    Paginate --> Track["Record ReadState: (mtime_ns, sha256, line_range)"]
    Track --> ReturnRead["Return numbered snippet to LLM"]

    ReturnRead --> EditCall["LLM calls edit_file(path, old_string, new_string)"]
    EditCall --> CheckRead{"Was file read in this session?"}
    CheckRead -- "No" --> ErrUnread["Return error: Read file first"]
    CheckRead -- "Yes" --> CheckStale{"Does current sha256 match ReadState?"}
    CheckStale -- "No (changed on disk)" --> ErrStale["Return error: File modified externally, re-read"]
    CheckStale -- "Yes" --> Normalize["Normalize line endings internally (remember CRLF/LF)"]
    Normalize --> Match{"Find matches for old_string"}
    Match -- "0 matches" --> ErrMissing["Return error + closest-line hint & whitespace clue"]
    Match -- ">1 matches & !replace_all" --> ErrAmbiguous["Return error listing exact line numbers of matches"]
    Match -- "Valid match" --> AtomicWrite["Restore CRLF/LF -> write temp file -> fsync -> os.replace"]
    AtomicWrite --> UpdateState["Update ReadState with new sha256 & mtime_ns"]
    UpdateState --> ReturnOK["Return compact diff + line summary to LLM"]
```

---

## 4. Deep Dive

### 4.1 Line-Numbered Paginated Reads

Never return an unbounded whole file (a 2,400-line file burns ~30k tokens and causes context rot, Ch. 09). Build `read_file` with **four guardrails**:
1. **Pagination (`start_line`/`limit` or `offset`/`limit`):** Default to ~200–2,000 lines plus a hard byte cap (~30–50 KB), always printing total lines and the next `start_line` hint (`... [257 more lines; call read_file(start_line=56)]`).
2. **1-based line numbers (`   42 | `):** Lets the model cite exact locations and paginate cleanly. *(Warn in the tool description never to paste `42 | ` prefixes into `edit_file`, and detect `^\s*\d+\s*\|\s?` in failed edits!)*
3. **Per-line character cap:** Clamp single lines above ~1,000–2,000 chars (`... [truncated N chars]`) so minified JS/SVG/base64 lines cannot overflow context.
4. **Binary detection:** Scan the first 8 KB for null bytes (`\x00`) or invalid UTF-8; return file type + byte size instead of replacement-char soup (`\ufffd`).

---

### 4.2 Edit Formats Compared: Whole-File vs. `str_replace` vs. Unified Diffs

- **Whole-File Rewrite (`write_file`):** Simple and works even on tiny local models, but slow/costly above ~150 lines and prone to truncation or `// ... unchanged ...` laziness. Best for new or tiny (<100-line) files.
- **Search-and-Replace (`str_replace` JSON or Aider `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE`):** Model copies an exact verbatim block to replace; zero line-number math, easy to validate strictly. Repeats context lines in both `old` and `new`.
- **Context-Anchored Unified Diffs (`udiff` & OpenAI V4A `apply_patch`):** Drops fragile line-count hunk headers (`@@ -42,7 +42,9 @@`, which LLMs miscount constantly) in favor of context anchors (`@@`), ` ` unchanged lines, `-` deletions, and `+` additions inside `*** Begin Patch` / `*** Update File:` / `*** Add File:` / `*** Delete File:` / `*** End Patch`. Most token-efficient for multi-hunk and multi-file atomic batches, though harder to parse and best on models trained for it.

| Dimension | Whole-File Rewrite | Search-and-Replace (`str_replace`) | Context-Anchored Diff (`udiff` / V4A) |
| :--- | :--- | :--- | :--- |
| **Output Token Efficiency** | Poor (scales with whole file) | Good (changed block × 2) | Best (changed lines + 1× context) |
| **Needs Line-Count Math?** | No | No | No (context-anchored; standard `git diff` does) |
| **Multi-File Atomic Envelope** | 1 file/call | 1 file/call (or batch array) | Native multi-file envelope |
| **Parser Complexity** | Trivial | Low | Medium–High |
| **Model Compatibility** | All models | Almost all frontier models | Best on fine-tuned/frontier models (e.g., Codex) |
| **Main Failure Mode** | Truncation, lazy placeholders | Ambiguous/whitespace mismatch | Missing leading space on context lines |

> **Practical Default:** For multi-provider harnesses, **`str_replace` + `write_file`** is the highest-ROI default; add V4A `apply_patch` when specifically targeting Codex-family models.

---

### 4.3 Whitespace, Line Endings (`CRLF`/`LF`), Fuzzy Traps & Ambiguity

Four invisible gremlins cause ~80% of edit failures:
1. **`CRLF` vs. `LF` line endings:** LLMs always emit `\n`, so matching raw `\r\n` Windows files fails, while writing `\n` back dirties all 2,000 lines in `git diff`. **Fix:** Detect dominant line ending on read, normalize in memory to `\n` for matching, and restore the original ending before saving.
2. **Tabs vs. spaces & trailing whitespace:** Tab-indented files (Go, Makefiles) or stray trailing spaces trip exact byte matches when a model emits spaces.
3. **Exact matching vs. fuzzy fallback trap:** Claude Code uses strict exact matching (zero silent mis-edits); OpenCode uses a cascading matcher (`Exact` → `LineTrimmed` → `IndentationFlexible` → Levenshtein `BlockAnchor`). **Caution:** Trailing-whitespace normalization is safe *if* uniqueness holds, but loose Levenshtein thresholds (65%–80%) can match an *already-edited* block with a stale `old_string` and **silently revert the agent's own fix**!
4. **Ambiguity (multiple matches):** Unless `replace_all=True` is explicitly set, an edit **must match strictly 1 location** (`count == 1`). If `count > 1`, fail and list exact line numbers so the model adds 2–3 surrounding context lines.

---

### 4.4 Atomic Writes, Stale-Read Guards & Encoding Safety

1. **Mandatory Read-Before-Edit + `(mtime_ns, sha256)` Stale-Read Guard:** Track canonical `realpath` snapshots on every `read_file`. Refuse edits on unread files or files whose content changed externally (IDE save, formatter hook, parallel tool). Checking `mtime_ns` + `size_bytes` is instant, while `sha256` catches sub-millisecond writes and avoids false alarms on `touch`.
2. **Atomic Writes (`mkstemp` + `fsync` + `os.replace`):** Standard `open(path, "w")` truncates the target to 0 bytes immediately, destroying the file on crash or `Ctrl+C`. Instead: create a temp file **in the same directory** (required for POSIX atomic `os.replace` on the same filesystem, avoiding `EXDEV`), copy `st_mode` permission bits (preserving executable `0o755`), write + `flush()` + `os.fsync()`, swap via `os.replace(tmp, target)`, and unlink `tmp` on error.
3. **UTF-8 BOM & Encoding Safety:** Read raw bytes (`"rb"`), detect and remember UTF-8 BOM (`b"\xef\xbb\xbf"`), decode strict UTF-8 (refusing silent corruption of binary/non-UTF-8 files), and re-attach the BOM on write if originally present.

---

### 4.5 Actionable Edit Error Messages

Treat failed edits as next-turn prompts: showing closest matching lines directly inside the error often lets the model self-correct in 1 turn without an extra `read_file` call.

| Failure | Actionable Error Returned to LLM |
| :--- | :--- |
| **Unread file** | `Cannot edit 'src/auth/tokens.py' before reading it. Call read_file first.` |
| **Stale read** | `'src/auth/tokens.py' changed on disk since last read (checksum mismatch). Re-read before retrying.` |
| **Ambiguous match** | `old_string matched 3 times (lines 44, 118, 203). Add 2-3 surrounding lines or set replace_all=True.` |
| **Not found** | `old_string not found. Closest match (89% similar) at lines 43-46:` + numbered snippet + `(file uses 4 spaces; old_string started with a tab).` |
| **No-op edit** | `old_string and new_string are identical; no changes made.` |

---

## 5. How Real Harnesses Do It

- **Claude Code (`Read` + `Edit`):** Enforces 1-based paginated reads with line/char caps, mandatory read-before-edit tracking, mtime staleness checks, and strict exact-match uniqueness (`replace_all` opt-in).
- **OpenAI Codex CLI (`apply_patch`):** Uses post-trained V4A multi-file patches (`*** Begin Patch` / `@@` anchors), validates against `..` traversal, and returns structured `completed`/`failed` statuses.
- **Aider:** Benchmarked edit formats systematically (switching GPT-4 Turbo from `SEARCH/REPLACE` to `udiff` jumped refactoring pass rate from **20% → 61%** and cut laziness 3×) and picks the best format per model family (`diff`, `udiff`, `diff-fenced`, `whole`).
- **OpenCode:** Runs a cascading fuzzy matcher (`Exact` → `LineTrimmed` → `WhitespaceNormalized` → `IndentationFlexible` → `BlockAnchor`), while demonstrating why loose similarity cutoffs risk silently reverting earlier edits.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Model pastes `  42 \| ` line prefixes into `old_string` | Warn explicitly in schema and detect `^\s*\d+\s*\|\s?` in failed edits to call it out. |
| Editing a Windows `CRLF` file rewrites all lines to `LF` | Detect dominant line ending before normalizing; restore original ending before writing. |
| Two parallel `edit_file` calls targeting the same file race | Serialize writes per canonical path (Ch. 04) or apply a `multi_edit` list in memory before one atomic write. |
| Loose 70% fuzzy matching silently edits wrong block or reverts fixes | Keep matching exact (+ line-ending normalization) and return rich closest-match error hints instead. |
| Non-atomic `Path.write_text()` leaves 0-byte file on crash | Write to sibling temp file in target directory, copy `st_mode`, `fsync`, and `os.replace`. |
| `os.replace` on a symlink replaces the symlink or escapes workspace | Resolve canonical `realpath`, verify inside workspace root (Ch. 22), and write to resolved target. |

---

## 7. Key Takeaways & Quick Self-Check

- **Paginate and number reads:** Enforce line, byte, and per-line character caps, detect binary files, and show 1-based line numbers.
- **Prefer surgical edits over whole-file rewrites:** `str_replace` (universal default) and context-anchored V4A diffs (`apply_patch`) cut output tokens and latency drastically.
- **Preserve invisible metadata:** Normalize `CRLF`/`LF` in memory, then restore original line endings, UTF-8 BOM, and `st_mode` permissions on save.
- **Guard disk integrity deterministically:** Require read-before-edit, check `(mtime_ns, sha256)` staleness, enforce uniqueness unless `replace_all=True`, and commit via same-dir `mkstemp` + `fsync` + `os.replace`.
- **Make edit errors self-correcting:** Include ambiguous line numbers and closest-match snippets so the LLM fixes mistakes in one turn.

### Quick Self-Check

1. **Why is calling `open(path, "w")` directly dangerous inside an agent harness, and why must the temporary file in an atomic write live in the *same directory* as the target file?**
   <details>
   <summary>Show Answer</summary>
   <code>open(path, "w")</code> truncates the file to 0 bytes immediately before writing; a crash or <code>Ctrl+C</code> destroys the user's file. Atomic <code>os.replace</code> swaps the directory entry cleanly only when both paths sit on the same filesystem/mount point; placing the temp file in <code>/tmp</code> can fail with <code>EXDEV</code> (cross-device link).
   </details>

2. **Why do modern agent diff formats like OpenAI's V4A `apply_patch` omit standard unified-diff hunk line numbers like `@@ -42,7 +42,9 @@`?**
   <details>
   <summary>Show Answer</summary>
   LLMs excel at copying verbatim surrounding context but frequently miscount line arithmetic inside standard <code>git diff</code> headers, causing strict <code>patch</code> tools to reject valid edits. Context-anchored diffs locate edits via unchanged surrounding lines instead.
   </details>

3. **What subtle failure mode can happen if you add a loose Levenshtein fuzzy matcher (e.g., 65% similarity) as a fallback inside `edit_file`?**
   <details>
   <summary>Show Answer</summary>
   A stale <code>old_string</code> can exceed the similarity threshold against a block that was <em>already edited</em> in an earlier turn (or a similar sibling function), silently reverting or overwriting previous work without raising an error.
   </details>

4. **A file on disk uses Windows `CRLF` (`\r\n`) endings. What two bugs occur if your harness doesn't handle line endings explicitly?**
   <details>
   <summary>Show Answer</summary>
   First, multi-line <code>old_string</code> snippets from the LLM contain <code>\n</code>, so exact matches against raw <code>\r\n</code> bytes fail. Second, normalizing to <code>\n</code> without restoring <code>\r\n</code> on save rewrites every line and creates a massive noisy <code>git diff</code>.
   </details>

---

[← 13. Short-Term vs. Long-Term Memory](../02-context-and-memory/13-short-term-vs-long-term-memory.md) | [Table of Contents](../README.md) | [15. Codebase Search (Ripgrep, Glob, Semantic Indexing) →](./15-codebase-search-ripgrep-glob-semantic-indexing.md)
