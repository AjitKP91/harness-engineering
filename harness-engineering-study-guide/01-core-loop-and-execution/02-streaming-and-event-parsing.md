> **Module 1: Core Loop & Execution** | Prerequisites: Chapter 01 | Reading Time: ~12 min
>
> [← 01. Agent Tool-Use Loop](./01-agent-tool-use-loop.md) | [Table of Contents](../README.md) | [03. Tool Schema Design & Structured Outputs →](./03-tool-schema-design-and-structured-outputs.md)

# 02. Streaming & Event Parsing

In Chapter 01, we treated `call_llm()` like a black box: send messages in, get a finished response out. If you build an agent that way, your user stares at a frozen terminal for 15 to 45 seconds on every turn wondering whether the program hung.

Production harnesses consume a **live stream of incremental events** over HTTP. They paint text milliseconds after generation starts, reassemble fragmented JSON tool arguments piece by piece, and let the user hit `Escape` the instant the agent heads in the wrong direction.

---

## 1. The Simple Idea: A Live Phone Call vs. Waiting for a Voicemail

Imagine calling a colleague for directions to a restaurant:

- **Non-streaming (voicemail):** They record a 30-second message while you wait in total silence. If they give directions to the *wrong* place in second 3, you cannot interrupt until the whole recording downloads.
- **Streaming (live phone call):** You hear the first word in half a second, know the line is alive, and can jump in immediately if they head the wrong way.

**What breaks without proper streaming?**
1. **Perceived latency:** Users assume an app froze after ~2 seconds of silence.
2. **Proxy timeouts:** Firewalls and load balancers kill idle HTTP connections after 30–60 seconds (`504 Gateway Timeout`). Streaming keeps bytes flowing.
3. **Corrupted tool calls:** Streamed tool arguments arrive chopped into tiny fragments like `{"pa`, `th": "src/`, `app.py"}`. A naive parser crashes or mangles UTF-8 characters mid-turn.

---

## 2. Why This Matters in a Real Agent Harness

Suppose a model starts generating in **0.7 seconds** (**Time-To-First-Token / TTFT**) and streams at **60 tokens/sec** for a 1,200-token turn:

| Metric | Non-Streaming (`stream: false`) | Streaming (`stream: true`) |
| :--- | :--- | :--- |
| **Time until user sees anything** | **20.7 seconds** (full wait) | **0.7 seconds** (TTFT) |
| **Live cancellation** | Only after all 1,200 output tokens are paid for | Immediately (aborting at token 100 saves 1,100 output tokens) |
| **Proxy idle timeout risk** | High on long patches | Near zero (continuous chunks + `ping` keepalives) |
| **Multi-channel UI** | Single wall of text at the end | Separate live feeds for **thinking**, **prose**, and **tool status** |

Streaming does not make the GPU faster: it makes latency transparent, enables instant cancellation, and keeps connections alive.

---

## 3. The Big Picture

Here is how raw network bytes move from the LLM API to your UI and agent loop:

```mermaid
flowchart TD
    Server["LLM API Server (HTTP 200, Content-Type: text/event-stream)"]
    Decoder["1. Byte Decoder + Line / SSE Frame Parser\nTextDecoder(stream: true) handles split UTF-8;\nbuffers until blank line -> emits { event, data }"]
    subgraph Demux["2. Block Demultiplexer & Accumulator (State per block index)"]
        direction LR
        Think["Thinking Buffer\n(text + signature)"]
        Text["Text Buffer\n(visible prose)"]
        Args["Tool Args Buffer\n(raw JSON string)"]
    end
    OutThink["UI: Thinking Pane"]
    OutText["UI: Markdown Stream"]
    OutTool["Wait for block_stop -> JSON.parse(buf)\n-> Tool Dispatcher"]

    Server -->|"Raw TCP byte chunks"| Decoder
    Decoder -->|"Parsed SSE JSON payloads"| Demux
    Think --> OutThink
    Text --> OutText
    Args --> OutTool
```

Keep these three layers strictly separated: **Layer 1** handles raw HTTP/SSE framing, **Layer 2** normalizes provider events and assembles complete blocks, and **Layer 3** (UI + agent loop) consumes clean typed events.

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Server-Sent Events (SSE) Over HTTP Streams

Major LLM APIs (Anthropic Messages, OpenAI Responses, Gemini `?alt=sse`, and local servers like vLLM/Ollama) stream via **Server-Sent Events (SSE)**: a one-way HTTP response (`Content-Type: text/event-stream`) where each event is plain text separated by a **blank line** (`\n\n`):

```text
event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Let me check "}}

event: ping
data: {"type":"ping"}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}

event: message_stop
data: {"type":"message_stop"}
```

Two wire-level rules matter most in practice:
1. **TCP chunks do not align with SSE events.** One socket read can contain half a JSON line or three events stuck together. Keep a rolling buffer, normalize `\r\n` to `\n`, ignore keepalive comments starting with `:`, and split only on `\n\n`.
2. **Multi-byte UTF-8 characters can split across chunks.** A 3–4 byte emoji or non-ASCII character sliced across two packets turns into garbled `?` symbols if decoded chunk-by-chunk. Always use a stateful streaming decoder (`TextDecoder("utf-8")` with `{ stream: true }` in JS/TS, or an incremental UTF-8 decoder in Python).

#### How the Three Major Providers Map the Same Stream Lifecycle

| Stream Event | Anthropic Messages | OpenAI Responses | Gemini (`?alt=sse`) |
| :--- | :--- | :--- | :--- |
| **Text delta** | `content_block_delta` (`text_delta`) | `response.output_text.delta` | `candidates[0].content.parts[].text` |
| **Tool args delta** | `content_block_delta` (`input_json_delta`) | `response.function_call_arguments.delta` | `functionCall` part |
| **Thinking delta** | `thinking_delta` + `signature_delta` | `reasoning` item / summary delta | Part with `thought: true` + `thoughtSignature` |
| **Turn complete** | `message_delta` (`stop_reason`) → `message_stop` | `response.completed` / `response.incomplete` | Chunk with `finishReason` |

---

### 4.2 Reassembling Incremental JSON Tool Arguments

During streaming, tool arguments arrive as raw partial JSON strings across multiple events:

```text
index=1 start: tool_use (id="toolu_01P9", name="edit_file")
index=1 delta: "{\"pa"
index=1 delta: "th\": \"src/auth.py\", \"line\": 42}"
index=1 stop:  now safe to JSON.parse() -> {"path": "src/auth.py", "line": 42}
```

Follow three strict rules:
1. **Buffer per block `index` (or `item_id`), never one global string.** A model can emit multiple tool calls in a single turn (Chapter 04); keying a map `buffers[index]` keeps Tool A's fragments isolated from Tool B's.
2. **Only `JSON.parse()` for execution after the block closes *and* the turn wasn't truncated.** Never run a tool from partial JSON. For UX during huge file writes, show a simple byte counter (`"Writing src/auth.py... 1.4 KB"`) or a read-only preview, never execute early.
3. **Default empty buffers to `{}`.** Zero-argument tools (like `get_git_status()`) often emit zero argument deltas. Calling `JSON.parse("")` throws; treat `buf.trim() === ""` as `{}`.

---

### 4.3 Separating Thinking, Text, and Tool Channels

A single assistant turn from a reasoning model often contains all three block types:

```text
Block 0: [thinking]  "The test fails with 200 instead of 401. Let me check jwt.py..."
Block 1: [text]      "I'll inspect the JWT check in `src/auth/jwt.py`."
Block 2: [tool_use]  read_file(path="src/auth/jwt.py", start_line=1, end_line=80)
```

- **In your UI:** Route `thinking` to a collapsible muted pane, `text` to the main Markdown stream, and `tool_use` to compact status cards (`Running pytest...`) instead of raw JSON.
- **In your saved conversation history (critical rule):** Providers attach verification metadata to streamed thinking blocks, such as Anthropic's cryptographic `signature` (and opaque `redacted_thinking` blocks), Gemini's `thoughtSignature`, and OpenAI's `reasoning` items. **Preserve these blocks and signatures verbatim** when sending history back on the next turn within the same model family. Editing whitespace or stripping signatures triggers `400 Bad Request` validation errors.

---

### 4.4 Mid-Stream Failures, Truncation, and Backpressure

Because HTTP headers (`200 OK`) are sent *before* generation begins, failures can happen silently mid-stream:

| Failure Mode | What Actually Happens | Required Harness Defense |
| :--- | :--- | :--- |
| **Inline SSE `error` in `200 OK`** | Server hits overload 4s into generation; cannot change HTTP status, so it sends `event: error` mid-stream. | Inspect `event === "error"` / `payload.type === "error"` / `response.failed` and pass to retry logic (Ch. 05). |
| **Silent Mid-Stream Disconnect (EOF)** | TCP drops cleanly before `message_stop` / `response.completed`; iterator ends with no exception. | Track `receivedTerminalEvent` (set `true` only on explicit completion event). If `false` at EOF, treat as retryable network failure, never `end_turn`. |
| **Mid-Tool `max_tokens` Truncation** | Token cap cuts off JSON mid-argument (some APIs may still fire item-done before `response.incomplete`). | Wrap `JSON.parse()` in `try/catch` *and* verify final `stop_reason` before dispatching any tool. |
| **Malformed Proxy Frames** | Corporate proxies or local servers inject HTML error pages or broken JSON into the stream. | Guard `JSON.parse(frame.data)` per frame, log raw bytes to debug logs, and emit a typed `stream_error`. |
| **UI Backpressure** | Fast models (150+ tok/s) outpace synchronous terminal Markdown redraws, spiking CPU and lagging `Ctrl+C`. | Use pull-based async iteration (`for await`) and coalesce UI redraws to a steady **16–33ms** (~30–60 FPS) cadence (Ch. 34). |

---

## 5. How Real Harnesses Do It

- **Claude Code:** Parses Anthropic SSE into an internal event bus separating thinking, prose, and tool inputs, preserves cryptographic thinking signatures verbatim across tool turns, shows live spinners while JSON streams, and wires `Escape` directly to `AbortController`.
- **OpenAI Codex CLI:** Consumes OpenAI Responses SSE inside its Rust core and pushes typed `Event` enums across an async channel to the TUI, decoupling network parsing from frame-throttled terminal rendering.
- **Gemini CLI:** Wraps streaming inside a core `Turn` generator emitting normalized `Content`, `Thought`, `ToolCallRequest`, `Error`, and `Finished` events while preserving `thoughtSignature` and retrying premature stream closes.
- **OpenCode:** Normalizes streams from Anthropic, OpenAI, Gemini, and local providers into one unified part stream (`text`, `reasoning`, `tool-call`) and coalesces rapid deltas before rendering.

---

## 6. Common Pitfalls & Quick Checklist

| Pitfall | Fix |
| :--- | :--- |
| Decoding each TCP chunk independently (`.toString("utf8")`) | Use a stateful streaming UTF-8 decoder (`TextDecoder` with `{ stream: true }`). |
| Assuming 1 TCP chunk = 1 SSE event | Buffer decoded text and split only on `\n\n`. |
| Concatenating tool JSON into one global string | Map buffers per block `index` / `item_id` and default `""` to `{}`. |
| Stripping or mutating thinking signatures | Store thinking blocks + provider signatures untouched in assistant history. |
| Treating EOF without a terminal event as success | Require `message_stop` / `response.completed` / `finishReason` before completing a turn. |
| Redrawing the UI on every single token delta | Decouple parsing from rendering; flush UI frames every 16–33ms. |

---

## 7. Build It Yourself: Mini-Lab

Below is a compact, dependency-free **TypeScript** streaming parser implementing both layers: UTF-8/chunk-safe SSE framing (`parseSseFrames`) and block-indexed demultiplexing with signature preservation, empty-arg handling, inline error detection, and premature-EOF checks (`parseAnthropicStream`).

```typescript
export type ToolCall = { id: string; name: string; input: Record<string, unknown> };

export type HarnessStreamEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_start"; id: string; name: string }
  | { type: "turn_complete"; stopReason: string; assistantBlocks: unknown[]; toolCalls: ToolCall[] }
  | { type: "stream_error"; message: string; retryable: boolean };

/** Layer 1: Raw TCP byte stream -> SSE frames (UTF-8 & chunk-boundary safe). */
async function* parseSseFrames(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8"); // Stateful decoder prevents split UTF-8 bugs
  let buf = "";

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");

      let cut: number;
      while ((cut = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        let event = "message";
        const dataLines: string[] = [];
        for (const line of raw.split("\n")) {
          if (!line || line.startsWith(":")) continue; // Ignore blank / keepalive comments
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (dataLines.length) yield { event, data: dataLines.join("\n") };
      }
    }
    decoder.decode(); // Flush decoder state on clean end
  } finally {
    reader.releaseLock();
  }
}

/** Layer 2: SSE frames -> separated UI channels + API-ready assistant blocks. */
export async function* parseAnthropicStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<HarnessStreamEvent> {
  const blocks = new Map<number, any>();
  const finished: unknown[] = [];
  const toolCalls: ToolCall[] = [];
  let stopReason = "unknown";
  let sawStop = false;

  for await (const frame of parseSseFrames(body, signal)) {
    if (frame.event === "ping") continue;
    let msg: any;
    try {
      msg = JSON.parse(frame.data);
    } catch {
      yield { type: "stream_error", message: "Malformed SSE JSON frame", retryable: true };
      return;
    }

    if (frame.event === "error" || msg.type === "error") {
      const retryable = ["overloaded_error", "rate_limit_error"].includes(msg.error?.type);
      yield { type: "stream_error", message: msg.error?.message ?? "Mid-stream error", retryable };
      return;
    }

    if (msg.type === "content_block_start") {
      const cb = msg.content_block;
      blocks.set(msg.index, {
        type: cb.type, id: cb.id, name: cb.name,
        text: cb.text ?? cb.thinking ?? "", json: "",
        sig: cb.signature ?? "", data: cb.data,
      });
      if (cb.type === "tool_use") yield { type: "tool_start", id: cb.id, name: cb.name };
    } else if (msg.type === "content_block_delta") {
      const b = blocks.get(msg.index);
      const d = msg.delta;
      if (!b) continue;
      if (d.type === "text_delta") { b.text += d.text; yield { type: "text_delta", text: d.text }; }
      else if (d.type === "thinking_delta") { b.text += d.thinking; yield { type: "thinking_delta", text: d.thinking }; }
      else if (d.type === "signature_delta") { b.sig += d.signature; } // Preserve verbatim
      else if (d.type === "input_json_delta") { b.json += d.partial_json; }
    } else if (msg.type === "content_block_stop") {
      const b = blocks.get(msg.index);
      blocks.delete(msg.index);
      if (!b) continue;
      if (b.type === "text") finished.push({ type: "text", text: b.text });
      else if (b.type === "thinking") finished.push({ type: "thinking", thinking: b.text, signature: b.sig });
      else if (b.type === "redacted_thinking") finished.push({ type: "redacted_thinking", data: b.data });
      else if (b.type === "tool_use") {
        try {
          const input = b.json.trim() ? JSON.parse(b.json) : {}; // Default empty args to {}
          finished.push({ type: "tool_use", id: b.id, name: b.name, input });
          toolCalls.push({ id: b.id, name: b.name, input });
        } catch {
          yield { type: "stream_error", message: `Truncated JSON for '${b.name}'`, retryable: false };
          return;
        }
      }
    } else if (msg.type === "message_delta" && msg.delta?.stop_reason) {
      stopReason = msg.delta.stop_reason;
    } else if (msg.type === "message_stop") {
      sawStop = true;
    }
  }

  if (signal?.aborted) return;
  if (!sawStop) {
    yield { type: "stream_error", message: "Premature EOF before message_stop", retryable: true };
    return;
  }
  // Dispatch toolCalls only after verifying stopReason (e.g. "tool_use", not "max_tokens")
  yield { type: "turn_complete", stopReason, assistantBlocks: finished, toolCalls };
}
```

---

## 8. Key Takeaways & Quick Self-Check

- **Streaming fixes perceived latency, timeouts, and cancellation**: cutting wait time from total generation time down to TTFT and letting users abort bad runs early.
- **Respect wire boundaries:** Buffer TCP chunks until `\n\n` and always use a stateful UTF-8 streaming decoder.
- **Accumulate tool JSON per block `index`:** Parse only after the block closes (defaulting `""` to `{}`) and guard `JSON.parse()` against `max_tokens` truncation.
- **Preserve thinking blocks and signatures verbatim:** Route thinking, prose, and tool calls to separate UI surfaces, but keep reasoning signatures untouched in saved history.
- **Catch silent failures and backpressure:** Check inline SSE `error` events inside `200 OK`, require a terminal event before trusting EOF, and throttle UI redraws to 16–33ms.

### Quick Self-Check

**1. Why can a streaming LLM request fail *after* the server already returned HTTP `200 OK`?**
<details>
<summary>Show Answer</summary>
In Server-Sent Events (SSE), the HTTP status line and headers are sent immediately when the stream opens, before the model finishes generating tokens. If the backend hits an overload or internal failure mid-generation, it cannot retroactively change the HTTP status code; instead, it emits an inline SSE <code>error</code> event or drops the TCP connection before sending the terminal event.
</details>

**2. A model calls two tools in parallel during a single streamed turn. What bug happens if you accumulate `input_json_delta` fragments into a single `let toolJson = ""` variable?**
<details>
<summary>Show Answer</summary>
If deltas or lifecycles for the two tool calls overlap or aren't reset cleanly per block index, fragments from Tool 1 and Tool 2 concatenate into invalid JSON like <code>{"path":"a.py"}{"path":"b.py"}</code>, causing <code>JSON.parse()</code> to throw. Always key your argument buffers by block <code>index</code> (or <code>item_id</code>).
</details>

**3. Why must you keep `signature` (Anthropic) or `thoughtSignature` (Gemini) untouched when storing streamed thinking blocks in conversation history?**
<details>
<summary>Show Answer</summary>
Providers use those cryptographic/opaque signatures to verify that reasoning blocks passed back in multi-turn tool-use loops actually came from the model and were not tampered with or merged improperly. Stripping, editing, or concatenating them with unsigned blocks causes subsequent API turns to fail validation.
</details>

**4. What happens if your terminal UI runs a full Markdown re-layout synchronously on every single `text_delta` event from a fast 150-token/sec model?**
<details>
<summary>Show Answer</summary>
It creates severe consumer backpressure: the UI thread saturates CPU, the terminal flickers, and pending chunks pile up so user cancellation feels sluggish. The fix is to decouple ingestion from rendering by buffering text deltas and flushing UI redraws on a steady 16–33ms (~30–60 FPS) cadence.
</details>

---

[← 01. Agent Tool-Use Loop](./01-agent-tool-use-loop.md) | [Table of Contents](../README.md) | [03. Tool Schema Design & Structured Outputs →](./03-tool-schema-design-and-structured-outputs.md)
