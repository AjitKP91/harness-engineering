> **Module 7: Reliability & Evaluation** | Prerequisites: Chapters 06, 11 & 36 | Reading Time: ~12 min
>
> [← 36. Checkpointing, Snapshots & Rollback](./36-checkpointing-snapshots-and-rollback.md) | [Table of Contents](../README.md) | [38. Telemetry, Tracing & Token/Cost Accounting →](./38-telemetry-tracing-and-token-cost-accounting.md)

# 37. Transcript Logging & Deterministic Replay

Because LLMs are probabilistic and codebases constantly shift, reproducing a user's bug live ("burned \$3.50 in a loop and deleted a config") rarely works twice. An **append-only JSONL transcript** acts as an aviation black box, and a **deterministic replay engine** replays recorded sessions offline in milliseconds at \$0 cost with 100% repeatability.

---

## 1. The Simple Idea

Combine an **airplane flight data recorder** (appending immutable lines every moment so everything survives power loss) with a **chess score sheet** fed into a simulator. Without it, harnesses suffer **un-debuggable ghost bugs**, **corrupted `session.json` files** on mid-write crashes, and **slow, expensive, flaky CI tests** against live LLM APIs.

---

## 2. Why This Matters in a Real Agent Harness

One append-only transcript becomes the **single source of truth** powering five features:
- **Crash-proof `--resume`:** Replaying the JSONL restores exact session state (Ch. 06).
- **Non-destructive `/rewind` branching:** Events carry `uuid` and `parent_uuid`, creating a new branch from an earlier point without deleting audit history (Ch. 36).
- **10 ms deterministic bug reproduction:** Stub LLM and tools from a failing user transcript inside `pytest`.
- **Security & cost audits:** Verify permission gates and locate where agents stall.
- **UI decoupling:** TUI, web dashboards, and HTML replay viewers read the same file.

---

## 3. The Big Picture

Every event passes through a **Redaction & Large-Blob Offloading Pipeline** into an append-only `.jsonl` log + content-addressed `blobs/` directory:

```mermaid
flowchart LR
    Loop["Agent Loop (Turns, LLM, Tools)"] --> Pipe["Redactor + Large-Blob Offloader"]
    Pipe -->|"Append 1 JSON line + fsync"| Log["session.jsonl (Append-Only Truth)"]
    Pipe -->|"Payloads > 32 KB"| Blobs["blobs/sha256.txt (Full Output)"]
    Log --> Resume["Crash Recovery & Session Resume"]
    Log --> Replay["VCR Replay Harness (Offline Tests)"]
    Log --> Audit["Cost, Safety & Failure Analytics"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Append-Only JSONL Event Logs & Tree-Structured Branching

**JSONL (JSON Lines / NDJSON)** writes one self-contained JSON object per `\n`-terminated line:

| Property | Single `session.json` | Append-Only `.jsonl` | SQLite |
| :--- | :--- | :--- | :--- |
| **Write cost** | $O(N)$ full rewrite | **$O(1)$ append 1 line** | $O(\log N)$ |
| **Crash mid-write** | Corrupts whole file | **Discard last partial line; all prior turns intact** | Safe (WAL) |
| **Streaming reads** | Load whole file in RAM | **Line-by-line constant memory** | SQL queries |
| **CLI tools / tailing** | Needs full parse | **Native `jq`, `rg`, `tail -f`, `wc -l`** | `sqlite3` CLI |

Storing `uuid` + `parent_uuid` per line keeps the disk format strictly append-only while representing `/rewind` branches as a tree:

```mermaid
flowchart LR
    e1["e1 (user: 'Fix login')"]
    e2["e2 (assistant: tool_use read_file)"]
    e3["e3 (tool_result: auth.py)"]
    e4["e4 (assistant: bad fix · abandoned after /rewind)"]
    e5["e5 (user: 'Use JWT instead' · parent_uuid = e3)"]
    e6["e6 (assistant: good fix)"]

    e1 --> e2 --> e3
    e3 -.->|"abandoned branch"| e4
    e3 -->|"active branch"| e5 --> e6
```

### 4.2 Schema Discipline: Recording Prompts, Responses, Tools, Timings & Errors

Every line shares a consistent envelope (`seq`, `uuid`, `parent_uuid`, UTC `ts`, `session_id`, `type`, `payload`) plus `"v": 1` schema version and environment fingerprint (`cwd`, `model`, `harness_version`, `git_head`) in `session_start`:

```json
{"seq":1,"uuid":"ev_01","parent_uuid":null,"ts":"2026-04-12T15:01:00.112Z","session_id":"sess_8f2a","type":"session_start","payload":{"v":1,"cwd":"/repo","model":"claude-sonnet-4-6","harness_version":"1.8.2","git_head":"a91f3c2"}}
{"seq":2,"uuid":"ev_02","parent_uuid":"ev_01","ts":"2026-04-12T15:01:00.140Z","session_id":"sess_8f2a","type":"user_message","payload":{"text":"Fix the failing auth test"}}
{"seq":3,"uuid":"ev_03","parent_uuid":"ev_02","ts":"2026-04-12T15:01:02.490Z","session_id":"sess_8f2a","type":"llm_response","payload":{"model":"claude-sonnet-4-6","stop_reason":"tool_use","ttft_ms":420,"duration_ms":2350,"usage":{"input_tokens":8120,"cache_read_tokens":7400,"output_tokens":94},"content":[{"type":"tool_use","id":"call_1","name":"run_command","input":{"cmd":"pytest tests/test_auth.py"}}]}}
{"seq":4,"uuid":"ev_04","parent_uuid":"ev_03","ts":"2026-04-12T15:01:03.910Z","session_id":"sess_8f2a","type":"tool_result","payload":{"tool_use_id":"call_1","name":"run_command","status":"error","exit_code":1,"duration_ms":1415,"output_preview":"FAILED tests/test_auth.py::test_expired_token...","blob_ref":null}}
{"seq":5,"uuid":"ev_05","parent_uuid":"ev_04","ts":"2026-04-12T15:01:04.002Z","session_id":"sess_8f2a","type":"error","payload":{"category":"infra_rate_limit","http_status":429,"retry_after_ms":2000,"attempt":1}}
```

Log HTTP 429s, retries, permission denials, and compactions as first-class events, and separate `ttft_ms` from tool `duration_ms`.

### 4.3 Compact Transcripts vs. Full Payload Logs (Two-Tier Blob Offloading)

Inlining 2 MB test logs or 1.5 MB PNG screenshots bloats 30 turns to 60 MB. Use **Two-Tier Logging** (same principle as Ch. 11): write payloads above 16–32 KB once to `blobs/<sha256>.<ext>` and keep `truncated: true`, `byte_size`, `preview_head` + `preview_tail` (preserving error traces at the end), and `blob_ref` in `transcript.jsonl`:

| Log Mode | Contents | 50-Turn Size | Best For |
| :--- | :--- | :--- | :--- |
| **Compact Transcript** | Events, tool inputs, timings, head/tail previews, `blob_ref` pointers | 100 KB–800 KB | Fast `--resume`, `jq` inspection, bug reports, analytics |
| **Full Payload Log** | Compact transcript + raw `blobs/`, full system prompts, binary media | 2 MB–50 MB | Exact replay, deep prompt debugging, visual audit |

> **Tip:** Hash rendered system prompts + tool schemas once into a `prompt_snapshot` event and reference `prompt_hash` on each request: shrinks logs 80%+ and immediately exposes accidental Ch. 08 prompt-cache mutations.

### 4.4 Deterministic Replay & Mock-Tool Testing (VCR Cassettes)

Placing clean `LLMClient` and `ToolExecutor` interfaces around the loop lets one `.jsonl` cassette drive **three replay modes** (inspired by Ruby `vcr` / Python `pytest-recording`):

| Replay Mode | LLM Source | Tool Source | Tests |
| :--- | :--- | :--- | :--- |
| **1. Full Hermetic Replay** | Recorded JSONL | Recorded JSONL | Streaming parser, state machine, compaction, UI, cost math, loop guards (< 20 ms, \$0). |
| **2. Mock-LLM + Live Tools** | Recorded JSONL | Real sandbox tools | Real `edit_file`, `ripgrep`, sandbox rules, and rollback on a fixed call sequence. |
| **3. Live LLM + Mock Tools** | Live LLM API | Recorded outputs | Evaluates new prompts/models on identical historical tool outputs without live DBs/repos. |

**Avoiding brittle matching:** Combine **sequential cursor matching** (for LLM turns), **structural key matching** `(tool_name, canonical_json(input))` (so reordered parallel reads still hit the cassette), and **volatile field normalization** (scrubbing `/Users/alice/proj` → `/workspace`, random UUIDs, and timestamps).

### 4.5 Privacy, PII/Secret Redaction & Retention Policies

**Always redact BEFORE writing to disk (Ch. 25):**
1. **Known-value scrubbing:** Exact-match sensitive env values (`*_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `DATABASE_URL`, length ≥ 8) → `[REDACTED:ENV:<NAME>]`.
2. **Structured regexes:** API keys (`sk-`, `ghp_`, `AKIA`, `AIza`), PEM private key blocks, JWTs / `Bearer` headers, optional PII (emails/SSNs/Luhn cards).
3. **Permissions:** Strict POSIX `0700` session dirs and `0600` `.jsonl`/blob files.
4. **Retention & Ephemeral Mode:** Default TTL (e.g., 30 days) sweeping logs + blobs together, zero-persistence `--no-persist` / `HARNESS_EPHEMERAL=1`, and `myagent sessions purge`.

---

## 5. How Real Harnesses Do It

- **Claude Code:** Append-only `~/.claude/projects/<encoded-path>/<session-id>.jsonl` with `uuid`, `parentUuid`, `timestamp`, `sessionId`, `cwd`, and `type`, powering `--resume`, `/rewind` branching, and community HTML viewers (`claude-replay`).
- **OpenAI Codex CLI:** Date-sharded `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl` (plus `.jsonl.zst`) with `{timestamp, type, payload}` records (`session_meta`, `turn_context`, `response_item`, `event_msg`).
- **SWE-agent / Harbor / OpenHands & Playwright Trace Viewer:** Structured `.traj`/JSONL timelines linked to content-addressed media/output blobs for offline benchmark inspection.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Redacting outputs but not inputs/errors** | `curl -H "Authorization: Bearer ..."` in `tool_use.input` leaks plaintext into `.jsonl`. | Scrub the *entire* event payload (inputs, outputs, prompts, errors) before serialization. |
| **Concurrent unbuffered writes** | Parallel tools (Ch. 04) interleave bytes on one line, corrupting JSONL. | Funnel writes through a mutex/single writer serializing one complete line + `\n`. |
| **Logging raw SSE token chunks** | 500-token response becomes 500 JSON lines, bloating transcripts 20×. | Log assembled messages + `ttft_ms`/`duration_ms`; reserve raw wire chunks for `--debug-wire-log`. |
| **Brittle date-hashed cassettes** | Hashing `"Today is 2026-04-12"` breaks every replay test tomorrow. | Inject fake clocks, normalize paths/dates, and match tools structurally. |
| **Orphaned blobs after TTL deletion** | Deleting `.jsonl` while leaving `blobs/` leaks 10 GB over a year. | Scope `blobs/` inside each session folder for atomic deletion (or ref-count GC). |

---

## 7. Build It Yourself: Mini-Lab

This thread-safe Python logger + VCR replayer scrubs secrets before disk writes, offloads payloads > 8 KB into `0600` SHA-256 blobs, recovers cleanly from a torn crash line, and replays recorded LLM/tool steps offline by structural key.

```python
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("ANTHROPIC_OR_OPENAI_KEY", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("GITHUB_TOKEN", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36}\b")),
    ("AWS_ACCESS_KEY", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("BEARER_TOKEN", re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._\-]{16,}")),
]


class SecretRedactor:
    def __init__(self, extra_secrets: list[str] | None = None) -> None:
        self.literals = [s for s in (extra_secrets or []) if len(s) >= 8]

    def scrub_str(self, text: str) -> str:
        for secret in self.literals:
            if secret in text:
                text = text.replace(secret, "[REDACTED:LITERAL]")
        for label, pattern in SECRET_PATTERNS:
            text = pattern.sub(f"[REDACTED:{label}]", text)
        return text

    def scrub(self, obj: Any) -> Any:
        if isinstance(obj, str):
            return self.scrub_str(obj)
        if isinstance(obj, list):
            return [self.scrub(x) for x in obj]
        if isinstance(obj, dict):
            return {k: self.scrub(v) for k, v in obj.items()}
        return obj


class TranscriptWriter:
    def __init__(self, session_dir: Path, session_id: str, blob_threshold_bytes: int = 8192, redactor: SecretRedactor | None = None) -> None:
        self.session_id, self.session_dir = session_id, session_dir
        self.blobs_dir, self.log_path = session_dir / "blobs", session_dir / "transcript.jsonl"
        self.blob_threshold = blob_threshold_bytes
        self.redactor = redactor or SecretRedactor()
        self._lock, self._seq, self._last_uuid = threading.Lock(), 0, None
        self.session_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.blobs_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

    def _offload_if_large(self, text: str) -> dict[str, Any]:
        raw = text.encode("utf-8")
        if len(raw) <= self.blob_threshold:
            return {"inline": text, "truncated": False, "blob_ref": None}
        digest = hashlib.sha256(raw).hexdigest()
        blob_rel = f"blobs/{digest}.txt"
        blob_path = self.session_dir / blob_rel
        if not blob_path.exists():
            blob_path.write_bytes(raw)
            os.chmod(blob_path, 0o600)
        return {
            "inline": f"{text[:1500]}\n... [{len(raw)} bytes offloaded to {blob_rel}] ...\n{text[-1500:]}",
            "truncated": True, "byte_size": len(raw), "blob_ref": blob_rel,
        }

    def append(self, event_type: str, payload: dict[str, Any], parent_uuid: str | None = None) -> str:
        clean_payload = self.redactor.scrub(payload)
        if event_type == "tool_result" and isinstance(clean_payload.get("output"), str):
            clean_payload["output"] = self._offload_if_large(clean_payload["output"])

        with self._lock:
            self._seq += 1
            ev_uuid = f"ev_{uuid.uuid4().hex[:12]}"
            record = {
                "seq": self._seq, "uuid": ev_uuid,
                "parent_uuid": parent_uuid if parent_uuid is not None else self._last_uuid,
                "ts": datetime.now(timezone.utc).isoformat(),
                "session_id": self.session_id, "type": event_type, "payload": clean_payload,
            }
            line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
            with open(self.log_path, "a", encoding="utf-8") as f:
                f.write(line)
                f.flush()
            self._last_uuid = ev_uuid
            return ev_uuid


def load_transcript_safe(log_path: Path) -> list[dict[str, Any]]:
    """Read JSONL line-by-line, safely discarding a torn final line after a crash."""
    events: list[dict[str, Any]] = []
    lines = log_path.read_text(encoding="utf-8").splitlines()
    for idx, line in enumerate(lines):
        if not line.strip():
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            if idx == len(lines) - 1:
                break
            raise ValueError(f"Corrupt JSONL line {idx + 1} in {log_path}")
    return events


class DeterministicReplayHarness:
    def __init__(self, session_dir: Path) -> None:
        self.session_dir = session_dir
        events = load_transcript_safe(session_dir / "transcript.jsonl")
        self._llm_queue = [e["payload"] for e in events if e["type"] == "llm_response"]
        self._llm_cursor = 0
        self._tool_map: dict[tuple[str, str], list[dict[str, Any]]] = {}
        pending: dict[str, tuple[str, str]] = {}
        for ev in events:
            if ev["type"] == "llm_response":
                for block in ev["payload"].get("content", []):
                    if block.get("type") == "tool_use":
                        pending[block["id"]] = (block["name"], json.dumps(block["input"], sort_keys=True))
            elif ev["type"] == "tool_result":
                if (cid := ev["payload"]["tool_use_id"]) in pending:
                    self._tool_map.setdefault(pending[cid], []).append(ev["payload"])

    def next_llm_response(self) -> dict[str, Any]:
        if self._llm_cursor >= len(self._llm_queue):
            raise AssertionError("Replay diverged: agent made more LLM calls than recorded!")
        resp = self._llm_queue[self._llm_cursor]
        self._llm_cursor += 1
        return resp

    def run_mock_tool(self, name: str, tool_input: dict[str, Any]) -> str:
        queue = self._tool_map.get((name, json.dumps(tool_input, sort_keys=True)))
        if not queue:
            raise AssertionError(f"Unexpected tool call during replay: {name}({tool_input})")
        out = queue.pop(0)["output"]
        if isinstance(out, dict) and out.get("blob_ref"):
            return (self.session_dir / out["blob_ref"]).read_text(encoding="utf-8")
        return out["inline"] if isinstance(out, dict) else str(out)
```

---

## 8. Key Takeaways & Quick Self-Check

- **Append-only JSONL is the session-log standard:** $O(1)$ writes, constant-memory streaming, `jq`/`rg` inspectability, and torn-line crash recovery.
- **Link events with `uuid` & `parent_uuid`:** Enables branching and `/rewind` without mutating historical audit lines.
- **Offload large blobs:** Keep `transcript.jsonl` compact with head/tail previews and SHA-256 `blobs/` references.
- **Turn transcripts into VCR cassettes:** Run hermetic replay tests in < 20 ms at \$0, or benchmark live LLMs against recorded tool cassettes.
- **Redact before writing:** Scrub secrets across inputs, outputs, and errors before serialization, enforce `0600` permissions, and set retention TTLs.

### Quick Self-Check

1. **Why is an append-only `.jsonl` file significantly safer than periodically overwriting a single `session.json` file?**
   <details><summary>Show Answer</summary>
   Overwriting a single `session.json` rewrites the whole file ($O(N)$) on every turn; if the process crashes or is killed mid-write, the entire JSON document becomes invalid and unparseable. With append-only `.jsonl`, each event is one independent line appended in $O(1)$ time, so a mid-write crash can only corrupt the single trailing line, which the loader can safely discard while preserving all earlier turns.
   </details>

2. **How does a harness support `/rewind` (rolling back 5 turns and trying a different path) while keeping its transcript strictly append-only?**
   <details><summary>Show Answer</summary>
   By giving every event a `uuid` and `parent_uuid`. Rewinding does not erase lines from the `.jsonl` file; instead, the next event simply sets its `parent_uuid` to the earlier checkpoint's `uuid`, forming a new branch in a tree. Walking `parent_uuid` pointers backward from the current leaf reconstructs the active conversation while keeping the full audit history intact.
   </details>

3. **In a VCR replay test, why is structural matching `(tool_name, canonical_json(input))` often better than sequential matching for mock tool execution?**
   <details><summary>Show Answer</summary>
   Because an agent or model often invokes independent read-only tools (like `grep` and `read_file`) in a slightly different order across runs. Structural matching lets the mock return the exact recorded output for each tool call regardless of ordering, while still catching genuinely unexpected or malformed tool calls.
   </details>

4. **A harness redacts `tool_result` outputs before writing to `transcript.jsonl`, yet an API key still leaked into the log. What are two likely places it came from?**
   <details><summary>Show Answer</summary>
   (1) **Tool inputs** (`tool_use.input`), such as a shell command containing `curl -H "Authorization: Bearer ..."` or an inline secret in `write_file`; and (2) **user prompts or error messages** (e.g., an HTTP exception trace echoing auth headers). The redactor must run over the *entire* event payload, not just tool outputs, before serialization.
   </details>

---

[← 36. Checkpointing, Snapshots & Rollback](./36-checkpointing-snapshots-and-rollback.md) | [Table of Contents](../README.md) | [38. Telemetry, Tracing & Token/Cost Accounting →](./38-telemetry-tracing-and-token-cost-accounting.md)
