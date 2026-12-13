> **Module 2: Context & Memory** | Prerequisites: Chapters 09–10 | Reading Time: ~13 min
>
> [← 10. Context Compaction & Summarization](./10-context-compaction-and-summarization.md) | [Table of Contents](../README.md) | [12. Progressive Disclosure & On-Demand Skills →](./12-progressive-disclosure-and-on-demand-skills.md)

# 11. Tool Output Truncation & Artifact Offloading

Compaction (Ch. 10) tidies up after dozens of turns, but what if **a single tool call** (`npm test`, `cat package-lock.json`, or `rg` hitting a 4 MB minified JS bundle) drops 350,000 tokens onto the desk in half a second? If compaction is the cleanup crew inside the room, **tool output truncation and artifact offloading are the floodgate at the front door.**

---

## 1. The Simple Idea: Saving the 600-Page Log Before Reading a 1-Page Preview

Think back to the **Remote Specialist on a Phone Call** (Ch. 00). If a test runner spits out a 600-page log full of color codes and 18,000 passing tests, a great on-site engineer never reads 600 pages over the phone:
1. **Strips noise** (ANSI color codes, progress-bar spam).
2. **Saves the complete log to disk** (`logs/run-14.txt`) so nothing is lost.
3. **Reads a 1-page preview** (metadata header + top setup lines + bottom failing stack trace + file path so the specialist can search or read specific middle ranges on demand).

**Key terms:** **Truncation** caps inline output size; **Head+Tail Truncation** preserves top setup/first errors and bottom stack traces/summaries; **Artifact Offloading** saves uncut output to a scratch file and returns a preview + path; **ANSI Escape Codes** (`\x1b[31m`) are terminal color sequences that waste tokens; **Minified Files** (`bundle.min.js`) cram megabytes onto 1 line; **Pagination** reads files in numbered line slices.

---

## 2. Why This Matters in a Real Agent Harness

- **Prevents single-turn crashes:** One runaway command (`2–10 MB` stdout) exceeds even huge context windows before compaction can fire.
- **Stops silent truncation hallucinations:** Silently slicing `output[:10000]` without an omission banner tricks the model into thinking it saw everything (*"All tests passed!"* while 14 failures sat past the cut).
- **Protects signal-to-noise & cost:** Stops 100k tokens of Webpack chatter or lockfiles from diluting attention and sitting in history for every subsequent turn.

---

## 3. The Big Picture

Every tool output (shell, file reads, search, HTTP, MCP) passes through one deterministic **Output Guard** before entering conversation history:

```mermaid
flowchart TD
    A["Raw Tool Output (bytes + exit code)"] --> B{"Binary / Non-Text?"}
    B -->|"Yes (null bytes / magic header)"| C["Return Metadata Stub Only (MIME, size, sha256)"]
    B -->|"No (UTF-8 text)"| D["Sanitize: Strip ANSI Codes + Normalize CR Progress Bars"]
    D --> E["Clamp Monster Single Lines (e.g. Minified JS / Base64)"]
    E --> F{"Fits Inline Budget? (Lines AND Bytes)"}
    F -->|"Yes"| G["Return Clean Inline Output + Exit Code"]
    F -->|"No"| H["Artifact Offloading: Write Full Output to Scratch File"]
    H --> I["Build Head + Tail Preview + Omission Banner"]
    I --> J["Attach File Pointer + Pagination / Grep Hints"]
    J --> K["Return Compact Tool Result to LLM"]
    K -.->|"On Demand Later"| L["Agent Calls read_file(range) or grep(pattern) on Scratch File"]
```

---

## 4. Deep Dive

### 4.1 Why Ordinary Commands Blow Up a 200k-Token Window

Code, JSON, minified JS, and ANSI codes tokenize densely (~1.5–3 chars/token), so everyday commands easily overflow 200k tokens:

| Innocent Command | Raw Size | Approx. Tokens | Impact on 200k Window |
| :--- | :--- | :--- | :--- |
| `cat package-lock.json` | 1.1 MB | ~350,000 | **175% (Instant Crash)** |
| `npm test` (40 failed snapshot diffs) | 650 KB | ~210,000 | **105% (Instant Crash)** |
| `rg "apiKey"` hitting `dist/bundle.min.js` | 2.4 MB (1 line!) | ~750,000 | **375% (Instant Crash)** |
| `git log -p` (forgot `-n 5`) | 4.8 MB | ~1,400,000 | **700% (Instant Crash)** |
| `docker build .` (raw `\r` bars + ANSI) | 420 KB | ~155,000 | **78% (Severe Context Rot)** |
| `curl .../users` (unpaginated JSON) | 380 KB | ~125,000 | **63% (Severe Context Rot)** |

---

### 4.2 Asymmetric Head+Tail Truncation + Dual Line/Byte Caps

Naive cuts break in predictable ways:
- **Head-only** chops off bottom test summaries and stack traces.
- **Tail-only** hides Error #1 in cascading TypeScript/Rust/C++ compiler errors.
- **Line-only caps** fail on 1-line 5 MB minified bundles.
- **Raw byte slicing (`raw[:16000]`)** splits multi-byte UTF-8 characters mid-codepoint (`UnicodeDecodeError`).

**Gold standard:** Enforce **both** a line cap AND a UTF-8-safe byte cap (e.g., `120–200` lines or `16 KB`), use **asymmetric Head+Tail** (**~25–30% Head** for startup & first root-cause error + loud omission banner + **~70–75% Tail** for final stack trace & summary), and **always pin structured metadata outside the body** (`exit_code`, duration, timeout/signal, raw size) so truncation never hides `exit_code: 1`.

| Strategy | Keeps First Error? | Keeps Final Stack Trace? | Handles 1-Line Minified Files? | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Head-Only** | Yes | No | Only with byte/line clamp | Paginated `read_file` from line 1 |
| **Tail-Only** | No | Yes | Only with byte/line clamp | Live daemon log tail |
| **Head + Tail (30% / 70%)** | Yes | Yes | Only with byte/line clamp | Shell commands, builds, tests |
| **Offload + Head/Tail Preview** | Yes | Yes (+ 100% recoverable) | Yes (with per-line clamp) | **Default for all oversized outputs** |

---

### 4.3 Artifact Offloading & Scratch-File Hygiene

When output exceeds the inline budget, write the full uncut text to a scratch file and return a ~1–3 KB **receipt** containing pinned metadata (`exit_code`, duration, total lines/bytes), the **exact scratch path**, line-numbered Head+Tail preview, and a `grep`/`read_file` tip. That cuts ~98% of tokens while letting the agent solve 90% of bugs immediately from the preview and `grep` the exact omitted middle in 5 ms without re-running slow test suites.

**Four scratch-artifact hygiene rules:**
1. **Store outside the Git working tree** (e.g., `~/.my-agent/sessions/<id>/artifacts/` or `/tmp/agent-scratch/<id>/`) so you never pollute `git status`, commit megabytes via `git add .`, or self-match in repo `ripgrep` searches.
2. **Deterministic, traceable filenames:** Include call ID + sanitized tool name (`call_019_run_command.log`) linked to JSONL transcripts (Ch. 37).
3. **Redact secrets before writing to disk (Ch. 25):** Scrub leaked API keys or tokens before saving artifacts to `/tmp`.
4. **Enforce disk quotas & streaming caps:** Spool stdout/stderr up to a hard cap (e.g., 20–50 MB) instead of buffering 4 GB from an infinite `yes` loop in RAM, and prune expired sessions.

---

### 4.4 Content-Aware Sanitization (4 Pre-Truncation Filters)

Normalize raw output *before* measuring lines or bytes (all four filters are implemented in Section 7's Mini-Lab):
1. **Binary detection:** Inspect the first 8 KB for null bytes (`b"\x00"`), binary magic headers (`\x89PNG`, `%PDF-`, `PK\x03\x04`, `\x7fELF`), or >30% non-printable control bytes. Return a metadata stub (`size`, `sha256`, saved `.bin` path) instead of feeding garbage replacement chars to the tokenizer.
2. **ANSI escape codes & `\r` progress bars:** Strip ANSI CSI/OSC sequences (`\x1b\[...`), normalize `\r\n` → `\n`, then for any line containing `\r`, keep only the text after the **last** `\r` (collapsing 100 `Downloading 1%...100%` frames into 1 line, often a 90% reduction on `docker build`/`curl`).
3. **Monster single lines & inline base64 blobs:** Clamp lines above `500–2,000` chars with `... [line truncated: N chars total]`, and collapse `data:...;base64,...` strings (>200 chars) into `<omitted N base64 chars>`.
4. **Consecutive duplicate spam:** Collapse 4,000 identical `[WARN] Retrying...` lines into 1 line + `... [previous line repeated 3,999 more times]`.

---

### 4.5 Paginating & Searching Offloaded Artifacts Safely

Make offloaded scratch files effortless to inspect without triggering a second blowup:
1. **Bounded line-numbered range reads:** `read_file(path, start_line, end_line)` capped at ~400–800 lines / 32–48 KB with a continuation hint (`Showing lines 1400-1500 of 4812`).
2. **Targeted pattern search:** Let the agent run `grep(pattern, path, context_lines=5)` over the scratch file to jump straight to `FAIL`, `Traceback`, or `ERROR`.
3. **Sandbox read access + `cat` boomerang protection:** Grant read access to the scratch directory inside your OS sandbox (Ch. 21–22), and detect if the model tries `cat <scratch_file>` so you guide it to `read_file` ranges / `grep` instead of recursively re-offloading the same file forever!

---

## 5. How Real Harnesses Do It

- **Manus AI:** Routes heavy web crawls and data dumps straight to VM files (`search_results_001.txt`), returning lightweight receipts so the agent queries rows via scripts or targeted reads.
- **Cursor:** Writes long tool outputs and integrated terminal logs directly to disk files for dynamic `tail`/`grep`/range inspection without silent lossy truncation.
- **LangChain Deep Agents (`deepagents`):** Uses spill-to-file middleware intercepting outputs above ~20k tokens, saving to its virtual filesystem and returning the path + short preview.
- **Claude Code & MCP Hosts:** Enforces result caps (including `maxResultSizeChars` for MCP tools), persists oversized outputs to temp files with explicit path pointers, clamps long lines, and pairs them with paginated `Read` (`offset` + `limit`).
- **OpenAI Codex CLI, Gemini CLI & OpenCode:** Enforce dual byte + line caps (~10–50 KB) with head/tail slicing and explicit omission counters.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Silent slicing (`output[:10000]`) with no banner | Always show an omission banner with total lines, bytes, and scratch file path. |
| Line-only cap (`max_lines=200`) without byte or per-line cap | Combine line cap + byte cap + per-line clamp to defeat 1-line minified JS/SVGs. |
| Saving scratch files inside the Git repo (`./.tmp.log`) | Write artifacts outside the workspace (`~/.my-agent/sessions/<id>/artifacts/` or `/tmp/...`). |
| Letting truncation erase non-zero `exit_code` or `timed_out` | Always pin exit code, duration, and timeout metadata at the top outside the truncated body. |
| Buffering 4 GB of stdout in RAM before truncating | Stream into a bounded spool file (e.g., 20–50 MB cap) and kill runaway processes on timeout (Ch. 17). |
| Raw byte slicing splitting multi-byte UTF-8 chars | Slice decoded text (or decode with `errors="ignore"` on final UTF-8 byte boundary). |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact, runnable **Python Output Guard & Artifact Offloader** implementing all four pre-truncation filters (binary detection, ANSI/`\r`/base64 cleaning, per-line clamping, and consecutive duplicate collapsing) plus dual line+byte budgeting, scratch-file offloading, and line-numbered asymmetric Head+Tail previews.

```python
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
BASE64_URI_RE = re.compile(r"(data:[a-zA-Z0-9.+/-]+;base64,)[A-Za-z0-9+/=]{200,}")


@dataclass(frozen=True)
class GuardConfig:
    max_inline_lines: int = 120
    max_inline_bytes: int = 16_000
    max_line_chars: int = 800
    head_lines: int = 20                      # ~25% head (startup + first error)
    tail_lines: int = 50                      # ~75% tail (final stack trace + summary)
    max_artifact_bytes: int = 20 * 1024 * 1024  # 20 MB disk safety cap


def is_binary_bytes(data: bytes, sample_size: int = 8192) -> bool:
    sample = data[:sample_size]
    if not sample:
        return False
    if b"\x00" in sample:
        return True
    control = sum(1 for b in sample if b < 32 and b not in (9, 10, 13, 27))
    return (control / len(sample)) > 0.30


def sanitize_and_dedupe(text: str, max_line_chars: int) -> list[str]:
    """Strip ANSI, collapse CR progress bars & base64 blobs, clamp lines, dedupe repeats."""
    text = ANSI_ESCAPE_RE.sub("", text.replace("\r\n", "\n"))
    text = BASE64_URI_RE.sub(
        lambda m: f"{m.group(1)}<omitted {len(m.group(0)) - len(m.group(1))} base64 chars>", text
    )
    out: list[str] = []
    prev: str | None = None
    repeats = 0

    def flush() -> None:
        nonlocal repeats
        if repeats:
            out.append(f"  ... [previous line repeated {repeats} more times]")
            repeats = 0

    for line in text.split("\n"):
        if "\r" in line:
            frames = [p for p in line.split("\r") if p]
            line = frames[-1] if frames else ""
        if len(line) > max_line_chars:
            line = f"{line[:max_line_chars]} ... [line truncated: {len(line)} chars total]"
        if line == prev:
            repeats += 1
        else:
            flush()
            out.append(line)
            prev = line
    flush()
    return out


def guard_tool_output(
    raw_bytes: bytes,
    *,
    tool_name: str,
    call_id: str,
    scratch_dir: Path,
    exit_code: int | None = None,
    duration_sec: float | None = None,
    config: GuardConfig = GuardConfig(),
) -> str:
    """Turn raw tool bytes into a context-safe string; offload oversized output to disk."""
    scratch_dir.mkdir(parents=True, exist_ok=True)
    safe_tool = re.sub(r"[^a-zA-Z0-9_-]+", "_", tool_name)[:32]
    meta = [p for p in [
        f"exit_code={exit_code}" if exit_code is not None else "",
        f"duration={duration_sec:.2f}s" if duration_sec is not None else "",
    ] if p]
    header = f"[{', '.join(meta)}]\n" if meta else ""

    # 1. Binary guard
    if is_binary_bytes(raw_bytes):
        digest = hashlib.sha256(raw_bytes).hexdigest()[:12]
        bin_path = scratch_dir / f"{call_id}_{safe_tool}.bin"
        bin_path.write_bytes(raw_bytes[: config.max_artifact_bytes])
        return f"{header}[Binary output: {len(raw_bytes):,} bytes, sha256={digest}...]\n[Saved to: {bin_path}]"

    # 2. Decode, sanitize, clamp & dedupe
    decoded = raw_bytes[: config.max_artifact_bytes].decode("utf-8", errors="replace")
    lines = sanitize_and_dedupe(decoded, config.max_line_chars)
    cleaned = "\n".join(lines)
    total_lines, total_bytes = len(lines), len(cleaned.encode("utf-8"))

    # 3. Fast path: fits both line AND byte inline budgets
    if total_lines <= config.max_inline_lines and total_bytes <= config.max_inline_bytes:
        return f"{header}{cleaned}"

    # 4. Offload full cleaned output & build line-numbered asymmetric Head+Tail preview
    artifact_path = scratch_dir / f"{call_id}_{safe_tool}.log"
    artifact_path.write_text(cleaned, encoding="utf-8")

    head_n = min(config.head_lines, total_lines)
    tail_n = min(config.tail_lines, max(0, total_lines - head_n))
    omitted = total_lines - head_n - tail_n
    head_block = "\n".join(f"{i + 1:>6} | {lines[i]}" for i in range(head_n))
    tail_block = "\n".join(f"{i + 1:>6} | {lines[i]}" for i in range(total_lines - tail_n, total_lines))

    preview = (
        f"{header}[Output truncated: {head_n} head + {tail_n} tail of {total_lines:,} lines "
        f"({total_bytes / 1024:.1f} KB)]\n"
        f"[Full output saved to: {artifact_path}]\n"
        f"[Tip: Use grep(pattern, '{artifact_path}') or read_file('{artifact_path}', start_line, end_line)]\n\n"
        f"--- HEAD ---\n{head_block}\n\n"
        f"... [{omitted:,} lines omitted - see {artifact_path}] ...\n\n"
        f"--- TAIL ---\n{tail_block}"
    )

    # Final UTF-8-safe hard byte ceiling
    raw_preview = preview.encode("utf-8")
    if len(raw_preview) > config.max_inline_bytes:
        suffix = f"\n... [hard-capped; full output at {artifact_path}]"
        budget = max(0, config.max_inline_bytes - len(suffix.encode("utf-8")))
        preview = raw_preview[:budget].decode("utf-8", errors="ignore") + suffix
    return preview
```

---

## 8. Key Takeaways & Quick Self-Check

### Key Takeaways
- **Guard the front door:** One unfiltered `cat`, `rg`, or `npm test` can overflow a 200k window before compaction runs.
- **Use asymmetric Head+Tail truncation + dual line & byte caps:** Preserve both startup/first error and final stack trace, while clamping minified single lines.
- **Offload instead of deleting:** Write full outputs to scratch files outside the Git tree and return a compact receipt with pinned `exit_code`, path, and `grep`/`read_file` hints.
- **Sanitize before measuring:** Detect binary files, strip ANSI codes, collapse `\r` progress bars, shrink base64 blobs, and deduplicate repeated log spam.
- **Never truncate silently:** Always report total size, omitted counts, and where the uncut file lives.

### Quick Self-Check

1. **Why is a line-count cap alone (e.g., `max_lines = 200`) unsafe for a coding-agent harness?**
   <details>
   <summary>Show Answer</summary>
   Minified files (<code>bundle.min.js</code>, single-line JSON, inline SVGs) pack megabytes onto <strong>1 line</strong>, sailing straight past a 200-line cap and flooding the window. Combine line caps with a byte cap AND a per-line character clamp.
   </details>

2. **Why does asymmetric Head+Tail truncation (e.g., 25% head / 75% tail) beat both Head-Only and Tail-Only for shell commands?**
   <details>
   <summary>Show Answer</summary>
   Head-Only keeps startup banners while chopping off failing assertions at the bottom. Tail-Only keeps the summary while hiding Error #1 at the top in cascading compiler failures (TypeScript, Rust, C++). Asymmetric Head+Tail keeps both ends, with <code>exit_code</code> pinned outside the body.
   </details>

3. **Why should offloaded scratch artifacts be stored outside the repository's Git working directory?**
   <details>
   <summary>Show Answer</summary>
   Saving scratch files inside the repo pollutes <code>git status</code>, risks accidental commits via <code>git add .</code>, and creates false hits in <code>ripgrep</code>/<code>glob</code> searches. Store them in an OS temp or session directory outside the workspace (with sandbox read permission).
   </details>

4. **How do carriage-return (`\r`) progress bars waste thousands of tokens in raw stdout, and how do you fix them deterministically?**
   <details>
   <summary>Show Answer</summary>
   In raw captured stdout, every overwritten frame (<code>1%\r2%\r...100%</code>) is preserved sequentially. After normalizing <code>\r\n</code> to <code>\n</code>, split each line on <code>\r</code> and keep only the final non-empty frame, collapsing hundreds of frames into one clean line.
   </details>

---

[← 10. Context Compaction & Summarization](./10-context-compaction-and-summarization.md) | [Table of Contents](../README.md) | [12. Progressive Disclosure & On-Demand Skills →](./12-progressive-disclosure-and-on-demand-skills.md)
