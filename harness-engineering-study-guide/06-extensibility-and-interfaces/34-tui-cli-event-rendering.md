> **Module 6: Extensibility & Interfaces** | Prerequisites: Chapters 02, 06 & 17 | Reading Time: ~13 min
>
> [← 33. Plugin & Configuration Discovery](./33-plugin-and-configuration-discovery.md) | [Table of Contents](../README.md) | [35. Client-Server Protocols (JSON-RPC, ACP, Daemon Architecture) →](./35-client-server-protocols-json-rpc-acp-daemon-architecture.md)

# 34. TUI / CLI Event Rendering

Even the smartest sandboxed agent loses developers in five minutes if its terminal flickers wildly, corrupts scrollback, hides live progress, or breaks `| jq` in CI. Terminals lack a DOM or pixel buffer, and half the time the caller is a GitHub Actions pipeline rather than a human. Turning live token streams, parallel tool calls, and diffs into a calm interactive TUI, while switching seamlessly to clean headless output in scripts, requires strict architectural separation.

---

## 1. The Simple Idea: A Sports Broadcast vs. a Live Ticker Feed

In a football broadcast:
1. **The game never draws pixels:** Players play; spotters emit structured events (*"14:22 Goal #9"*).
2. **The TV graphics engine (TUI Renderer)** subscribes to those events and draws scoreboards and replays smoothly at 30 FPS.
3. **The news wire (Headless Renderer)** consumes the exact same feed and prints structured NDJSON lines (`{"minute":14,"event":"goal","player":9}`) for scripts with no screen.

Calling `print()` directly inside your agent loop causes three failures: **interleaved output soup** from parallel tools, **ANSI color codes breaking CI pipelines**, and **tight coupling** that blocks adding a web or IDE UI later.

---

## 2. Why This Matters in a Real Agent Harness

- **Perceived Latency & Trust:** Streaming text deltas, spinners, and elapsed timers prevent users from assuming a 20-second test run hung and hitting `Ctrl+C`.
- **Cognitive Load & Reviewability:** Collapsible tool cards and syntax-highlighted diffs let humans review a 5-line edit without wading through 8,000 lines of raw logs.
- **Terminal Hygiene:** Raw input mode, hidden cursors, and alternate screen buffers persist globally; crashing without cleanup leaves the user's shell broken until they run `reset`.
- **CI Composability:** One typed event stream powers both interactive terminals and headless automation with zero duplicated engine logic.

---

## 3. The Big Picture

The core engine knows nothing about ANSI codes or terminal widths; pluggable sinks render the same event stream differently for humans, CI scripts, and disk logs:

```mermaid
flowchart LR
    ENGINE["Core Agent Engine (Loop, Tools, Sandbox)"] --> BUS["Typed Event Stream (AsyncIterable / EventEmitter)"]
    BUS --> DETECT{"Interactive TTY or Headless Mode?"}
    DETECT -- "Interactive TTY" --> TUI["TUI Renderer (Ink / Ratatui / OpenTUI)"]
    DETECT -- "Pipe / CI / --output-format" --> HEADLESS["Headless Renderer (Text / JSON / Stream-JSON NDJSON)"]
    BUS --> LOG["Transcript Logger (JSONL on Disk)"]

    TUI --> THROTTLE["Frame Throttler (30-60 FPS) + Diff Layout"]
    THROTTLE --> SYNC["DEC 2026 Sync Output + ANSI Escape Codes"]
    SYNC --> TERM["Terminal Emulator (Ghostty, iTerm2, Kitty, tmux)"]

    HEADLESS --> STDOUT["Clean stdout (Zero ANSI) + Semantic Exit Code"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Designing Great Developer UX in the Terminal

Four UI building blocks define great terminal agents:
1. **Streaming Markdown (No Half-Token Flashing):** Maintain a streaming block parser that commits completed paragraphs/code blocks once and re-renders only the active tail block with virtually closed fences (` ```python `) or bold markers (`**`) so syntax highlighting stays stable mid-stream.
2. **Syntax-Highlighted Diffs:** Show file path + delta summary (`src/auth.py  +4 -2`), muted line-number gutters, soft green/red backgrounds (readable on light and dark themes), word-level intraline highlights, and 2–3 lines of context.
3. **Collapsible Tool Panels:** Show a rolling 3–5 line tail while running, collapse to a 1-line summary on success (`✓ Bash: pytest tests/test_auth.py (14 passed) 1.8s` + `Press Ctrl+O to expand`), and auto-expand the error tail on failure.
4. **Spinners, Timers & Status Footer:** Pair a Braille spinner (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`) + state label + elapsed timer with a thin bottom footer showing model, context fill (`68k / 200k`), session cost (`$0.14`), and permission mode.

### 4.2 Terminal Architecture Basics

Five VT100-era mechanics still govern Ghostty, iTerm2, Kitty, Alacritty, and Windows Terminal:

1. **TTY vs. Non-TTY (`sys.stdout.isatty()`):** Never emit ANSI cursor movements, spinners, or raw-mode prompts when `stdout` is piped or redirected to a file.
2. **ANSI Escape Sequences (`\x1b[` CSI):**

| Sequence | Name | Effect |
| :--- | :--- | :--- |
| `\x1b[32m...\x1b[0m` | SGR Color & Reset | Green text followed by full style reset. |
| `\x1b[38;2;R;G;Bm` | 24-bit TrueColor | Exact RGB foreground color. |
| `\x1b[2K\r` | Erase Line + CR | Clears current row and moves cursor to column 0. |
| `\x1b[5A` | Cursor Up | Moves cursor up 5 rows to repaint an inline panel. |
| `\x1b[?25l` / `\x1b[?25h` | Hide / Show Cursor | Hides flicker during redraws; **must** restore on exit. |
| `\x1b[?1049h` / `\x1b[?1049l` | Alternate Screen | Full-screen canvas; restores original shell on exit. |
| `\x1b[?2004h` / `\x1b[?2004l` | Bracketed Paste | Wraps pasted multi-line blocks in `\x1b[200~...\x1b[201~` so newlines don't auto-submit. |
| `\x1b[?2026h` / `\x1b[?2026l` | DEC Mode 2026 | **Synchronized Output:** buffers writes and paints one atomic frame. |

3. **Raw Mode vs. Cooked Mode:** Switch `stdin` to raw mode (`tty.setraw()` in Python) to capture arrow keys, `Esc` mid-stream cancels, `Tab`, `Ctrl+O`, and turn-scoped `Ctrl+C` without killing the session. **Always restore raw mode, cursor, bracketed paste, and alt screen in `finally`, `SIGINT`, `SIGTERM`, and crash handlers.**
4. **Alternate Screen vs. Inline Scrollback vs. Inline Viewport:**

| Strategy | Mechanism | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **Inline Scrollback** *(Ink `<Static>`)* | Prints finalized items into native scrollback; redraws bottom active area. | Native selection, `Cmd+F`, copy-paste, persistent history. | Flickers if active block exceeds screen height; no split panes. |
| **Alternate Screen** *(`vim`/`htop`)* | Claims full viewport (`\x1b[?1049h`); app owns scrolling/layout. | Flat memory, zero scrollback corruption, rich modals/splits. | Loses native `Cmd+F`/scrollbars; screen vanishes on exit. |
| **Hybrid Inline Viewport** *(Ratatui)* | Fixed/dynamic bottom viewport + `insert_before` pushing completed lines to native scrollback. | Native scrollback + tidy active widgets. | Subtle `SIGWINCH` / `tmux` edge cases. |

5. **Resize Signals (`signal.SIGWINCH`):** Listen for `SIGWINCH`, re-query `shutil.get_terminal_size()`, invalidate cached wrap widths, and repaint cleanly so 120-col borders don't wrap into staircases in an 80-col pane.

### 4.3 Decoupling the Agent Engine via Typed Event Streams

Every state change becomes an immutable typed event delivered to any `EventSink`:

```python
from dataclasses import dataclass
from typing import Literal, Protocol


@dataclass(frozen=True)
class SessionInit:
    session_id: str
    model: str
    cwd: str

@dataclass(frozen=True)
class TurnStart:
    turn_id: int

@dataclass(frozen=True)
class ThinkingDelta:
    text: str

@dataclass(frozen=True)
class TextDelta:
    text: str

@dataclass(frozen=True)
class ToolStart:
    call_id: str
    name: str
    summary: str

@dataclass(frozen=True)
class ToolOutput:
    call_id: str
    chunk: str
    stream: Literal["stdout", "stderr"]

@dataclass(frozen=True)
class ToolEnd:
    call_id: str
    ok: bool
    duration_ms: int
    diff: str | None = None

@dataclass(frozen=True)
class ApprovalRequested:
    call_id: str
    command: str
    risk: Literal["low", "high"]

@dataclass(frozen=True)
class UsageUpdate:
    input_tokens: int
    output_tokens: int
    cost_usd: float

@dataclass(frozen=True)
class TurnEnd:
    turn_id: int
    stop_reason: str

@dataclass(frozen=True)
class AgentError:
    code: str
    message: str
    fatal: bool


AgentEvent = (
    SessionInit | TurnStart | ThinkingDelta | TextDelta | ToolStart | ToolOutput
    | ToolEnd | ApprovalRequested | UsageUpdate | TurnEnd | AgentError
)


class EventSink(Protocol):
    def on_event(self, event: AgentEvent) -> None: ...
    def dispose(self) -> None: ...
```

This unlocks **zero UI coupling**, simultaneous **fan-out** (TUI + Ch. 37 `TranscriptSink` + Ch. 38 `TelemetrySink`), and **deterministic UI replay testing** by feeding recorded `.jsonl` sessions at 10× speed for \$0.

### 4.4 Non-Interactive / Headless / CI Mode

Auto-enter headless mode when `-p`/`--print`/`exec` is passed, `not sys.stdout.isatty()`, or `CI=true` without a TTY. Support three formats:
- **`--output-format text`:** Final answer only on `stdout` with zero ANSI codes (`git diff | agent -p "Write commit msg" > MSG`).
- **`--output-format json`:** Single JSON summary object on completion (`result`, `session_id`, usage, cost, duration).
- **`--output-format stream-json` (NDJSON):** One JSON event line per step in real time for live CI dashboards and parent orchestrators.

Keep **`stdout` sacred** (all warnings, update notices, and debug logs go strictly to `stderr`), honor **`NO_COLOR`** and `FORCE_COLOR`, never hang on `[y/N]` in non-TTY (fail fast or return structured denial), and emit **semantic exit codes**:

| Code | Meaning | Typical CI Action |
| :---: | :--- | :--- |
| `0` | Success | Continue pipeline |
| `1` | General execution / agent error | Fail build, inspect logs |
| `2` | Invalid CLI args or config | Fix workflow YAML |
| `3` | Auth failure (missing/expired key) | Check CI secrets |
| `4` | Permission denied in non-interactive mode | Adjust `--allowedTools` policy |
| `5` | Rate limit / quota exceeded | Retry with backoff |
| `6` | Network / upstream connectivity error | Retry job |

### 4.5 Rendering Performance: Frame Throttling, DEC Mode 2026 & Unicode Width Bugs

1. **Frame Throttling (30–60 FPS):** Incoming events mutate in-memory UI state and set `dirty = True`; one timer paints every `16–33 ms` only when dirty, with a mandatory synchronous flush on `turn_end`/exit.
2. **Flicker-Free Redraws:** Never emit full-screen `\x1b[2J` routinely; diff against the prior frame buffer and wrap every repaint in **DEC Mode 2026** (`\x1b[?2026h` ... `\x1b[?2026l`, safe on older terminals or negotiated via `DECRQM`; supported in Ghostty, iTerm2, Kitty, WezTerm, Alacritty, Windows Terminal, modern `tmux`, and VS Code).
3. **Wide Unicode, Emoji & ANSI Width Bugs:** Never compute box padding with `len(text)`:

| String | Python `len()` | Terminal Columns | Why `len()` Lies |
| :--- | :---: | :---: | :--- |
| `"\x1b[32mOK\x1b[0m"` | `11` | `2` | ANSI escape sequences occupy **0 columns**. |
| `"日本語"` | `3` | `6` | East Asian wide chars (CJK) take **2 columns** each. |
| `"✅"` | `1` | `2` | Most emoji take **2 columns**. |
| `"👨‍👩‍👧‍👦"` | `7` | `2` | Zero-Width Joiner (ZWJ) clusters combine 7 code points into **one 2-column glyph**. |
| `"e\u0301"` (`é`) | `2` | `1` | Combining accents add **0 columns**. |
| `"\t"` | `1` | `1–8` | Tabs jump to next tab stop; expand to spaces first. |

A 1-column miscalculation wraps a line unexpectedly and breaks `\x1b[5A` cursor-up redraws into ghost artifacts. Strip ANSI codes first, segment grapheme clusters, and sum display widths (`wcwidth` in Python, `unicode-width` in Rust, `string-width` in JS).

---

## 5. How Real Harnesses Do It

- **Claude Code:** Built on React + Ink (`<Static>` inline scrollback), later adding **DEC Mode 2026** (`CLAUDE_CODE_FORCE_SYNC_OUTPUT=1`) and full **alternate-screen rendering** (`/tui fullscreen` / `CLAUDE_CODE_NO_FLICKER=1`) with `Ctrl+O` search; headless `claude -p` supports `json` / `stream-json` and semantic exit codes (`0`, `1`, `3`, `4`, `5`, `6`).
- **Gemini CLI:** React + Ink with alternate-screen support; `-p --output-format stream-json` bypasses Ink and emits raw JSONL events (`init`, `message`, `tool_use`, `tool_result`, `error`, `result`).
- **OpenAI Codex CLI:** Rust `codex-tui` on Ratatui + Crossterm using an **inline viewport** and differential cell-grid rendering consuming the exact same event model as `codex app-server`.
- **OpenCode:** Evolved from Go Bubble Tea to **OpenTUI** (Zig core + SolidJS/Yoga), acting as a thin client over a local server's SSE stream (Ch. 35).

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Broken shell after crash** | Terminal stops echoing keys and hides cursor after an exception. | Run `restore_terminal()` (`\x1b[?25h\x1b[?2004l\x1b[?1049l\x1b[0m` + restore cooked mode) in `finally`, `SIGINT`, `SIGTERM`, and crash hooks. |
| **ANSI codes leaking into pipes** | `agent -p ... \| jq .` fails on `\x1b[32m`. | Gate ANSI on `sys.stdout.isatty() and not os.environ.get("NO_COLOR")`; send logs to `stderr`. |
| **Scrollback ghosting** | Cursor-up counts logical `len(lines)` instead of wrapped visual rows. | Sum `math.ceil(visual_width(line) / cols)` per line. |
| **Unbounded tool output RAM** | 500k build log lines in TUI state freeze keystrokes. | Cap UI panel to a 200-line ring buffer and offload full output to disk (Ch. 11). |
| **Missing bracketed paste** | Pasting a 20-line stack trace submits 20 separate prompts. | Enable `\x1b[?2004h` and treat newlines inside `\x1b[200~...\x1b[201~` as literal text. |
| **CI hanging on `[y/N]` prompt** | GitHub Actions job times out after 6 hours waiting for input. | Disable interactive prompts in headless mode; enforce deterministic policy and exit `4`. |

---

## 7. Build It Yourself: Mini-Lab

This dependency-free Python `asyncio` renderer demonstrates automatic Headless NDJSON vs. Interactive TUI switching (`sys.stdout.isatty()` / `--json`), 30 FPS frame throttling, DEC Mode 2026 synchronized output, ANSI/Unicode-aware wrapped row counting, and guaranteed cursor cleanup.

```python
import asyncio
import json
import math
import os
import re
import shutil
import signal
import sys
import time
import unicodedata
from typing import Any

ESC = "\x1b"
SYNC_START, SYNC_END = f"{ESC}[?2026h", f"{ESC}[?2026l"
HIDE_CURSOR, SHOW_CURSOR = f"{ESC}[?25l", f"{ESC}[?25h"
CLEAR_LINE, RESET = f"{ESC}[2K\r", f"{ESC}[0m"
SPINNER = ("⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏")
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")


def visual_width(text: str) -> int:
    """Estimate terminal column width (handles ANSI, combining marks, ZWJ, CJK & emoji)."""
    clean = ANSI_RE.sub("", text).expandtabs(4)
    cols, skip_next = 0, False
    for ch in clean:
        if ch == "\u200d":  # ZWJ joins next emoji into same grapheme cluster
            skip_next = True
            continue
        if unicodedata.combining(ch) or unicodedata.category(ch) == "Cf" or ch == "\ufe0f":
            continue
        if skip_next:
            skip_next = False
            continue
        cp = ord(ch)
        wide = unicodedata.east_asian_width(ch) in ("W", "F") or (0x1F300 <= cp <= 0x1FAFF) or (0x2600 <= cp <= 0x27BF)
        cols += 2 if wide else 1
    return cols


class NdjsonRenderer:
    """Headless sink: zero ANSI, one JSON object per line on stdout."""

    def on_event(self, event: dict[str, Any]) -> None:
        sys.stdout.write(json.dumps(event) + "\n")
        sys.stdout.flush()

    def dispose(self) -> None:
        pass


class InlineTuiRenderer:
    """30 FPS throttled inline TUI with DEC Mode 2026 and cleanup guard."""

    def __init__(self) -> None:
        self.active_tools: dict[str, tuple[str, float]] = {}
        self.text_buffer = ""
        self.dirty = False
        self.frame_idx = 0
        self.prev_rows = 0
        self._running = True
        self._no_color = bool(os.environ.get("NO_COLOR"))
        sys.stdout.write(HIDE_CURSOR)
        sys.stdout.flush()
        self._task = asyncio.create_task(self._tick_loop())

    async def _tick_loop(self) -> None:
        while self._running:
            await asyncio.sleep(1 / 30)
            self.paint()

    def on_event(self, event: dict[str, Any]) -> None:
        kind = event["type"]
        if kind == "text_delta":
            self.text_buffer += event["text"]
        elif kind == "tool_start":
            self.active_tools[event["call_id"]] = (event["summary"], time.monotonic())
        elif kind == "tool_end":
            summary, _ = self.active_tools.pop(event["call_id"], (event["call_id"], 0.0))
            icon = "✓" if event["ok"] else "✗"
            if not self._no_color:
                icon = f"{ESC}[32m✓{RESET}" if event["ok"] else f"{ESC}[31m✗{RESET}"
            self._commit_static(f"{icon} {summary} ({event['duration_ms']}ms)")
        elif kind == "turn_end":
            self.paint()
            msg = f"--- Done (${event['cost_usd']:.4f}) ---"
            self._commit_static(msg if self._no_color else f"{ESC}[90m{msg}{RESET}")
        self.dirty = True

    def _clear_dynamic(self) -> None:
        if self.prev_rows == 0:
            return
        out = "".join(CLEAR_LINE + (f"{ESC}[1A" if i < self.prev_rows - 1 else "") for i in range(self.prev_rows))
        sys.stdout.write(out)

    def _commit_static(self, line: str) -> None:
        self._clear_dynamic()
        sys.stdout.write(line + "\n")
        sys.stdout.flush()
        self.prev_rows = 0

    def paint(self) -> None:
        if not self.dirty and not self.active_tools:
            return
        self.dirty = False
        cols = max(20, shutil.get_terminal_size((80, 24)).columns)
        lines: list[str] = [self.text_buffer] if self.text_buffer else []
        spin = SPINNER[self.frame_idx % len(SPINNER)]
        self.frame_idx += 1
        for summary, started in self.active_tools.values():
            sec = f"{time.monotonic() - started:.1f}s"
            lines.append(f"{spin} {summary} ({sec})" if self._no_color else f"{ESC}[36m{spin}{RESET} {summary} {ESC}[90m({sec}){RESET}")

        chunks = [SYNC_START]
        if self.prev_rows > 0:
            chunks.append(f"{ESC}[{self.prev_rows}A")
        visual_rows = 0
        for line in lines:
            chunks.append(CLEAR_LINE + line + "\n")
            visual_rows += max(1, math.ceil(visual_width(line) / cols))
        for _ in range(visual_rows, self.prev_rows):
            chunks.append(CLEAR_LINE + "\n")
        chunks.append(SYNC_END)
        sys.stdout.write("".join(chunks))
        sys.stdout.flush()
        self.prev_rows = visual_rows

    def dispose(self) -> None:
        self._running = False
        self._task.cancel()
        self.paint()
        sys.stdout.write(SHOW_CURSOR + RESET)
        sys.stdout.flush()


async def main() -> None:
    force_json = "--json" in sys.argv or not sys.stdout.isatty()
    renderer: NdjsonRenderer | InlineTuiRenderer = NdjsonRenderer() if force_json else InlineTuiRenderer()
    if hasattr(signal, "SIGWINCH") and isinstance(renderer, InlineTuiRenderer):
        signal.signal(signal.SIGWINCH, lambda *_: setattr(renderer, "dirty", True))

    try:
        renderer.on_event({"type": "tool_start", "call_id": "1", "summary": "Running pytest tests/auth.py"})
        await asyncio.sleep(0.9)
        renderer.on_event({"type": "tool_end", "call_id": "1", "ok": True, "duration_ms": 900})
        for chunk in ("Fixed ", "the ", "token ", "expiry ", "check! ✅"):
            renderer.on_event({"type": "text_delta", "text": chunk})
            await asyncio.sleep(0.08)
        renderer.on_event({"type": "turn_end", "cost_usd": 0.0125})
    finally:
        renderer.dispose()


if __name__ == "__main__":
    asyncio.run(main())
```

---

## 8. Key Takeaways & Quick Self-Check

- **Decouple engine from UI:** Emit immutable typed events; pluggable sinks handle TUI, headless NDJSON, transcripts, and telemetry.
- **Guard terminal state:** Always restore raw mode, cursor, bracketed paste, and alt screen on exit/signals.
- **Eliminate flicker:** Throttle to 30–60 FPS, diff frames instead of `\x1b[2J`, and wrap paints in **DEC Mode 2026**.
- **Never trust `len()` for columns:** Strip ANSI, segment grapheme clusters, and sum terminal display widths for CJK/emoji.
- **Make headless CI first-class:** Auto-detect non-TTY, emit zero ANSI on `stdout`, support `stream-json`, route logs to `stderr`, and return semantic exit codes.

### Quick Self-Check

1. **Why does wrapping a terminal redraw in DEC Mode 2026 (`\x1b[?2026h` ... `\x1b[?2026l`) eliminate screen flickering?**
   <details>
   <summary>Show Answer</summary>
   Without synchronized output, a terminal emulator repaints the screen on its own refresh cycle, which can land halfway between your app erasing old lines and writing new lines, causing visible blank flashes or tearing. DEC Mode 2026 tells the terminal to buffer all incoming ANSI writes until the closing sequence arrives, then paint the entire updated frame atomically in a single refresh.
   </details>

2. **What is the core UX trade-off between rendering a coding agent in the Alternate Screen Buffer versus Inline Scrollback?**
   <details>
   <summary>Show Answer</summary>
   **Inline scrollback** preserves native terminal scrolling, copy-paste, `Cmd+F` search, and visible history after exit, but makes complex layouts and flicker-free large redraws harder. The **alternate screen buffer** gives you a full-canvas flicker-free viewport with flat memory and split panes, but hides native terminal scrollback and requires the app to implement its own scrolling and transcript search.
   </details>

3. **Your TUI draws a 60-column border box using `60 - len(line)`, and the box suddenly breaks whenever a file contains a `✅` emoji or colored ANSI text. Why?**
   <details>
   <summary>Show Answer</summary>
   `len(line)` counts characters/code points, not visual terminal columns. ANSI escape sequences (like `\x1b[32m`) add to `len()` even though they take **0 columns**, while emojis (`✅`) and CJK characters occupy **2 columns** (and multi-codepoint ZWJ emojis like `👨‍👩‍👧‍👦` have `len() == 7` but only take 2 columns). You must strip ANSI sequences, segment grapheme clusters, and sum terminal display widths.
   </details>

4. **A teammate runs your coding agent in GitHub Actions with `--output-format stream-json`, and their `jq` pipeline crashes on startup. What are the two most likely culprits?**
   <details>
   <summary>Show Answer</summary>
   (1) Non-JSON text (such as a startup banner, update warning, debug `print()`, or ANSI escape codes) was accidentally written to `stdout` instead of `stderr`. (2) The agent tried to open an interactive TUI or print a human approval prompt instead of detecting headless/non-TTY mode.
   </details>

---

[← 33. Plugin & Configuration Discovery](./33-plugin-and-configuration-discovery.md) | [Table of Contents](../README.md) | [35. Client-Server Protocols (JSON-RPC, ACP, Daemon Architecture) →](./35-client-server-protocols-json-rpc-acp-daemon-architecture.md)
