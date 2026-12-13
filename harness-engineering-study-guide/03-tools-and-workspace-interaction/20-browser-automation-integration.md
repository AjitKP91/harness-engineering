> **Module 3: Tools & Workspace Interaction** | Prerequisites: Chapters 18–19 | Reading Time: ~12 min
>
> [← 19. Model Context Protocol (MCP) Client Architecture](./19-model-context-protocol-mcp-client-architecture.md) | [Table of Contents](../README.md) | [21. OS-Level Sandboxing (macOS Seatbelt, Linux Bubblewrap/Landlock, Containers) →](../04-sandboxing-and-security/21-os-level-sandboxing-seatbelt-bubblewrap-landlock-containers.md)

# 20. Browser Automation Integration

Chapters 14–19 gave our agent code reading, search, LSP diagnostics, shell access, background dev servers, and MCP. Yet without a real browser, a web coding agent is **blind to what renders on screen**: `npm run build` can succeed while the page renders blank from a runtime crash, an overlapping modal, or a 404 API call. Controlled browser automation closes the loop between editing web code and verifying what humans actually see.

---

## 1. The Simple Idea: Stepping Inside the Room

Imagine hiring an interior designer who is only allowed to inspect your living room's paper floor plan from the hallway. Every dimension "compiles" on paper, yet opening the door reveals the sofa blocking the light switch, a lamp cord that misses the outlet, and unreadable dark text on navy paint.

For web code, **source files are the floor plan** and **a live browser is stepping inside the room**:

- **Without browser integration:** The agent edits JSX/CSS, assumes it works, and forces the human to act as manual QA, pasting console errors and screenshots back into chat.
- **With browser integration:** The agent launches the dev server in the background (Ch. 18), opens `http://localhost:3000` in an isolated browser, clicks through flows, reads console and network failures, inspects layout, fixes bugs, and re-verifies before reporting done.

---

## 2. Why This Matters in a Real Agent Harness

Browser integration changes both capability and risk in three ways:

1. **Closing the Runtime & Visual Loop:** Modern Single-Page Applications (SPAs) return `<div id="root"></div>` to `curl`. Only a real browser executes JavaScript, evaluates CSS layout, hydrates state, fires `fetch()` calls, and surfaces runtime errors.
2. **Token & Speed Economics:** Dumping raw HTML or streaming 4K PNGs on every click burns **10,000–30,000 tokens per action** and still misses buttons by 15 pixels. The right perception strategy cuts token cost by ~10x while making clicks deterministic.
3. **Massive Attack Surface:** Opening arbitrary public webpages exposes the agent to **indirect prompt injections**. Without profile isolation, origin allowlists, and human-in-the-loop gates, reading a single untrusted page can turn into credential theft.

---

## 3. The Big Picture: The Closed Browser Feedback Loop

Browser automation connects background dev servers (Ch. 18) and MCP servers (Ch. 19) to a dedicated **Perception + Telemetry** pipeline guarded by a **Security Policy Gate**:

```mermaid
flowchart TB
    Agent["Agent Harness (Core Loop or Isolated Browser Subagent)"]
    DevSrv["Background Dev Server (localhost:3000 - Ch. 18)"]
    Gate["Deterministic Browser Policy Gate (Origin Allowlist, Auth/Payment Block, SSRF Guard)"]
    Engine["Browser Controller (Playwright / CDP / MCP)"]

    subgraph Browser["Isolated Ephemeral Browser Context"]
        Page["Rendered Web Page (DOM + CSS + JS)"]
        AX["Accessibility Tree Extractor (ref=e1, e2...)"]
        Vis["Viewport Screenshot + Optional Set-of-Mark"]
        Tel["Telemetry Listeners (Console, PageError, Network)"]
    end

    Agent -->|"1. Start server"| DevSrv
    Agent -->|"2. Action: navigate / click(e5) / fill"| Gate
    Gate -->|"Approved"| Engine
    Engine <-->|"CDP WebSocket"| Browser
    Page <-->|"HTTP / WS"| DevSrv
    AX -->|"3. Compact Observation Bundle"| Agent
    Vis -.->|"On-demand visual check"| Agent
    Tel -->|"Errors & failed 4xx/5xx"| Agent
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 How Playwright and the Chrome DevTools Protocol (CDP) Control a Browser

Browser control relies on two complementary layers:

- **Chrome DevTools Protocol (CDP):** Chromium's built-in remote-control API (the same pipe behind F12 DevTools), speaking **JSON-RPC over WebSocket** across domains: `Page` (navigate, screenshots, dialogs), `Runtime` (console logs, uncaught exceptions, JS evaluation), `Network` (request interception, status codes, headers), `Accessibility` (`Accessibility.getFullAXTree`), `Input` (mouse, keyboard, scroll), and `Emulation` (viewports, mobile emulation, `prefers-color-scheme`).

```json
// Harness -> Chromium (CDP WebSocket)
{ "id": 42, "method": "Page.navigate", "params": { "url": "http://localhost:3000/checkout" } }
// Chromium -> Harness (unsolicited error event)
{ "method": "Runtime.consoleAPICalled", "params": { "type": "error", "args": [{ "type": "string", "value": "TypeError: Cannot read properties of undefined (reading 'total')" }] } }
```

- **Playwright (Ergonomic Automation Layer):** Wraps CDP (plus Firefox and WebKit) to remove UI flakiness with four core features:
  1. **Actionability Auto-Waiting:** Waits until elements are attached, visible, stable, receiving pointer events, and enabled (including inside Shadow DOM and `<iframe>`s), eliminating brittle `sleep(2000)` hacks.
  2. **Cheap `BrowserContext` Isolation:** Spins up isolated cookie jars, `localStorage`, and caches inside one Chromium binary in ~20 ms, like disposable incognito windows.
  3. **Deterministic Network Interception (`context.route`):** Inspects, mocks, or blocks every HTTP request before it leaves the browser.
  4. **Built-in Accessibility Snapshots:** Extracts clean semantic trees ready for LLMs.

### 4.2 Perception Strategies: How the Agent "Sees" a Web Page

Modern web apps hold thousands of DOM nodes and utility classes. Four perception strategies trade off tokens, click reliability, and visual awareness:

1. **Raw HTML / DOM Dumping (Anti-Pattern):** `document.documentElement.outerHTML` yields 30,000–150,000 tokens of decorative `<div>`s, SVG paths, and hidden (`display: none`) or off-screen nodes. Never feed raw HTML into an agent loop.
2. **Accessibility Trees (AXTree) + Element Refs (Modern Default):** Extracts the browser's screen-reader semantic tree (roles, accessible names, live states like `checked`/`disabled`/`expanded`) as compact YAML with short deterministic refs (`ref=e1`, `ref=e2`):

```yaml
- heading "Checkout" [level=1] [ref=e1]
- textbox "Promo code" [ref=e2]
- button "Apply" [ref=e3]
- checkbox "Save card for next time" [checked] [ref=e4]
- button "Pay $49.00" [disabled] [ref=e5]
- alert [ref=e6]:
  - text: "Please enter a shipping address."
```

That whole screen costs **~65 tokens**, letting the model call `{ "tool": "browser_fill", "ref": "e2", "text": "SAVE20" }` and `{ "tool": "browser_click", "ref": "e3" }` instead of fragile CSS selectors or pixel guesses.

3. **Screenshots + Set-of-Mark (SoM) Visual Grounding:** AXTree snapshots cannot spot overlapping elements, clipped text, broken images, `<canvas>` apps (Figma, maps, charts), or unlabeled `<div onclick>` icons. Raw screenshots alone suffer **coordinate drift** and Retina scaling (`devicePixelRatio = 2`) misses. **Set-of-Mark** injects a temporary overlay using `getBoundingClientRect()` to draw numbered tags (`[1]`, `[2]`, `[3]`) on clickable boxes, lets a Vision-Language Model output `click(mark=14)`, then removes the overlay and clicks element `#14` reliably.
4. **Hybrid (AXTree-First + On-Demand Vision):** Default to fast AXTree snapshots for navigation, forms, and assertions; invoke screenshots or SoM selectively for CSS/layout/responsive checks, canvas UIs, or final visual verification.

| Perception Strategy | Typical Tokens / Step | Click Reliability | Sees CSS / Layout / Canvas? | Best Use Case |
| :--- | :--- | :--- | :--- | :--- |
| **Raw HTML Dump** | 20,000–150,000 | Low (fragile selectors, hidden nodes) | No | Almost never (use targeted DOM queries). |
| **AXTree + Element Refs** | 300–2,500 | Very High (semantic, refactor-proof) | No (structure & text only) | Default for E2E flows, forms, debugging, scraping. |
| **Raw Screenshot + `(x, y)`** | 1,000–4,000 (image) | Medium (coordinate drift / DPI bugs) | Yes | Pure visual verification or OS-level GUI control. |
| **Screenshot + Set-of-Mark** | 1,200–4,500 (image) | High (discrete `[N]` mark IDs) | Yes | Canvas apps, unlabeled icon UIs, visual debugging. |
| **Hybrid (AXTree + On-Demand Vision)** | Low avg (~800) | Very High | Yes, when needed | Production coding & general browser harnesses. |

### 4.3 Capturing Console Logs, Network Requests, DOM State & Visual Diffs

Automatically capture four diagnostic signals into bounded ring buffers:

1. **Console & Uncaught Exceptions (`console` + `pageerror`):** Attach listeners *before* navigating to catch early boot/hydration crashes. Record level, message, source file + line, and timestamp, and auto-surface `error` / `pageerror` entries in every tool result.
2. **Network Failures (`request` / `response` / `requestfailed`):** Track `fetch`/`xhr`/`document` calls and auto-highlight `status >= 400`, DNS/TLS/CORS failures, and timeouts with a truncated ~500-byte response body snippet. **Always redact** `Authorization`, `Cookie`, `Set-Cookie`, and `X-API-Key` headers before logging or returning to the LLM.
3. **Targeted DOM & Computed Style Inspection:** Query a single `ref` or selector for its bounding box (`x, y, width, height`), key computed styles (`display`, `z-index`, `color`, `overflow`), and horizontal overflow (`scrollWidth > clientWidth`).
4. **Visual Diffs:** Capture `baseline.png` and `after.png` at fixed viewports (`1280x720` desktop and `390x844` mobile) with `reducedMotion: "reduce"`. Compute `% pixels changed` and a highlighted diff image via `pixelmatch` or Pillow `ImageChops.difference`, then let a VLM verify intentional changes vs. regressions.

### 4.4 Browser Security: Profiles, Origins, Auth/Payment Gates & Prompt Injection

Connecting an agent to your signed-in Chrome browser creates a **Confused Deputy** vulnerability. If a blog post hides an indirect prompt injection (in 1px white text, an `aria-label`, or an image) telling the agent to open `mail.google.com`, find a password reset link, and send it to `https://evil.example/log?d=...`, the browser's **Same-Origin Policy (SOP)** does **not** protect you: SOP blocks cross-origin JavaScript, not an automation agent driving tabs with user-level authority.

Defend with **five deterministic security layers**:

1. **Isolated Ephemeral Profiles (Zero Ambient Credentials):** Never attach to the user's primary Chrome profile (`Default`). Launch a fresh ephemeral `BrowserContext` (or containerized browser) with zero cookies, saved passwords, or extensions, and wipe downloads/`localStorage` on teardown.
2. **Deterministic Origin Allowlists & SSRF Guard:** Enforce via `context.route(...)` or a forward proxy: allow only task-scoped origins (e.g., `http://localhost:3000` plus approved API/CDN domains), and always block `file://`, `chrome://`, `javascript:` navigations plus cloud metadata (`169.254.169.254`) and private networks (`10.0.0.0/8`, `192.168.0.0/16`) unless an explicit localhost port is whitelisted.
3. **Hard Auth & Payment Gates (Human Hand-Off):** Never let an agent enter user passwords, solve CAPTCHAs/anti-bot checks, or auto-confirm purchases. Deterministically classify login/OAuth/SSO pages and payment gateways (`checkout.stripe.com`, `paypal.com`, banking domains), hard-pause automation, and let the user complete the step in a visible browser pane before resuming.
4. **Privilege Separation (Breaking the Lethal Trifecta, Ch. 24):** Run browsing inside a **dedicated Browser Subagent** (Ch. 26) with **no shell and no host filesystem access**, so even a hijacked browser context cannot read `~/.ssh/id_rsa`, inspect `.env`, or run `git push`. Wrap returned snapshots in untrusted-data delimiters and attach tamper-proof **host facts** (actual visited origins, blocked origins, screenshot paths) separately from the subagent's prose.
5. **Anti-Abuse & Mutation Gates:** Require explicit user confirmation before uploading local files (`setInputFiles`), submitting external forms, or running bulk mutations on third-party sites.

---

## 5. How Real Harnesses Do It

- **Playwright MCP (`@playwright/mcp`, Microsoft):** Defaults to compact YAML AXTree snapshots (`browser_snapshot` with `[ref=eN]` tags), supports optional vision mode, isolates browser contexts, and exposes dedicated `browser_console_messages` and `browser_network_requests` tools.
- **Chrome DevTools MCP (`chrome-devtools-mcp`, Google):** Speaks raw CDP for deep frontend diagnostics: Core Web Vitals performance traces, network waterfalls, console stack traces, and CPU/network throttling.
- **Built-In Browser Subagents (Antigravity, Claude Code + Chrome, OpenHands):** Isolate browsing in a sandboxed subagent backed by a fast multimodal model (e.g., Gemini Flash). The parent coding agent starts the local dev server, delegates verification, and receives host-verified origin facts, console logs, and screenshots without exposing shell access or bloating coding context.
- **Stagehand (Browserbase) & Browser-Use:** Stagehand structures resilient flows around `act()`, `extract()`, and `observe()` with self-healing discovery; Browser-Use combines DOM/AXTree indexing, Set-of-Mark overlays, and ephemeral cloud browser sandboxes.

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Stale element refs (`ref=e5`)** | Re-renders or navigation detach old nodes and break clicks. | Clear the `ref -> locator` map on every navigation and attach fresh snapshots after state changes. |
| **Retina screenshot bloat** | Full-page `2880x5000` PNGs burn huge vision tokens and stall latency. | Pin `1280x720`, `device_scale_factor=1`, viewport-only JPEG/WebP (`quality=75`), and default to AXTree. |
| **Native dialog freeze** | `alert()` / `confirm()` / `beforeunload` hangs Playwright indefinitely. | Register `page.on("dialog", ...)` to log, auto-dismiss per policy, and report the dialog text. |
| **Orphan Chromium RAM leaks** | Unclosed browsers leak 200–500 MB each and OOM on retries. | Wrap lifecycles in `try/finally`, enforce idle timeouts, and register process-exit cleanup hooks. |
| **Secret leakage in network logs** | Captured `401` responses dump Bearer JWTs or cookies into transcripts. | Deterministically redact `authorization`, `cookie`, `set-cookie`, and `x-api-key` headers. |
| **Missed `target="_blank"` tabs** | Clicking a new-tab link leaves snapshots stuck on the old tab. | Listen to `context.on("page")` to track new tabs and surface tab switches in observations. |

---

## 7. Build It Yourself: Mini-Lab — A Safe AXTree + Telemetry Browser Harness

This Python Playwright blueprint combines all five pillars: an ephemeral `1280x720` (`device_scale_factor=1`, `reduced_motion="reduce"`) context, deterministic origin allowlist + SSRF guard via `context.route`, redacted ring-buffered console/network telemetry, bounded AXTree snapshots with `ref` IDs, and dialog auto-dismissal.

```python
import asyncio
import ipaddress
import socket
from collections import deque
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

from playwright.async_api import Browser, BrowserContext, Page, Route, async_playwright

INTERACTIVE_ROLES = {
    "button", "link", "textbox", "searchbox", "checkbox",
    "radio", "combobox", "listbox", "menuitem", "tab", "switch",
}
SENSITIVE_HEADERS = {"authorization", "cookie", "set-cookie", "x-api-key"}


@dataclass
class RefTarget:
    ref: str
    role: str
    name: str
    nth: int  # Disambiguates identical role+name pairs on the same page


@dataclass
class BrowserObservation:
    url: str
    title: str
    ax_snapshot: str
    console_errors: list[str] = field(default_factory=list)
    network_failures: list[dict[str, Any]] = field(default_factory=list)
    dialogs: list[str] = field(default_factory=list)


class SafeBrowserHarness:
    """Isolated, origin-restricted browser controller with AXTree perception."""

    def __init__(self, allowed_origins: set[str]):
        self.allowed_origins = allowed_origins  # e.g. {"http://localhost:3000"}
        self._pw = None
        self._browser: Browser | None = None
        self._context: BrowserContext | None = None
        self._page: Page | None = None
        self._refs: dict[str, RefTarget] = {}
        self._console_errors: deque[str] = deque(maxlen=50)
        self._network_failures: deque[dict[str, Any]] = deque(maxlen=50)
        self._dialogs: deque[str] = deque(maxlen=10)

    def _is_url_allowed(self, raw_url: str) -> bool:
        parsed = urlparse(raw_url)
        if parsed.scheme not in {"http", "https"}:
            return False
        if f"{parsed.scheme}://{parsed.netloc}" not in self.allowed_origins:
            return False  # Default-deny everything outside allowed_origins

        # SSRF defense: block link-local/metadata & private ranges except explicit localhost dev origins
        host = parsed.hostname or ""
        try:
            ip = ipaddress.ip_address(socket.gethostbyname(host))
            if ip.is_link_local or (ip.is_private and host not in {"localhost", "127.0.0.1", "::1"}):
                return False
        except OSError:
            return False
        return True

    async def start(self) -> None:
        self._pw = await async_playwright().start()
        self._browser = await self._pw.chromium.launch(headless=True)
        self._context = await self._browser.new_context(
            viewport={"width": 1280, "height": 720},
            device_scale_factor=1,
            reduced_motion="reduce",
        )
        await self._context.route("**/*", self._route_guard)
        self._page = await self._context.new_page()
        self._attach_listeners(self._page)

    async def _route_guard(self, route: Route) -> None:
        if not self._is_url_allowed(route.request.url):
            self._network_failures.append({"url": route.request.url, "blocked": "origin_not_allowed"})
            await route.abort("blockedbyclient")
            return
        await route.continue_()

    def _attach_listeners(self, page: Page) -> None:
        page.on("console", lambda m: self._console_errors.append(f"[{m.type}] {m.text}") if m.type in {"error", "warning"} else None)
        page.on("pageerror", lambda err: self._console_errors.append(f"[uncaught] {err}"))
        page.on("response", lambda res: (
            self._network_failures.append({
                "method": res.request.method,
                "url": res.url,
                "status": res.status,
                "headers": {k: ("[REDACTED]" if k.lower() in SENSITIVE_HEADERS else v) for k, v in res.headers.items()},
            })
            if res.status >= 400 else None
        ))
        page.on("dialog", lambda d: self._handle_dialog(d))

    def _handle_dialog(self, dialog: Any) -> None:
        self._dialogs.append(f"{dialog.type}: {dialog.message}")
        asyncio.create_task(dialog.dismiss())

    async def navigate(self, url: str) -> BrowserObservation:
        if not self._is_url_allowed(url):
            raise PermissionError(f"Blocked navigation to unapproved origin: {url}")
        assert self._page
        self._refs.clear()
        await self._page.goto(url, wait_until="domcontentloaded", timeout=15_000)
        return await self.observe()

    async def click(self, ref: str) -> BrowserObservation:
        await self._resolve_ref(ref).click(timeout=10_000)
        return await self.observe()

    async def fill(self, ref: str, value: str) -> BrowserObservation:
        await self._resolve_ref(ref).fill(value, timeout=10_000)
        return await self.observe()

    def _resolve_ref(self, ref: str):
        assert self._page
        target = self._refs.get(ref)
        if not target:
            raise ValueError(f"Unknown or stale ref '{ref}'. Take a fresh snapshot first.")
        return self._page.get_by_role(target.role, name=target.name, exact=True).nth(target.nth)

    async def observe(self) -> BrowserObservation:
        """Build a bounded AXTree snapshot + drain newly occurred console/network errors."""
        assert self._page
        # Newer Playwright versions replace page.accessibility.snapshot() with
        # locator.aria_snapshot() (YAML) or CDP Accessibility.getFullAXTree.
        raw_tree = await self._page.accessibility.snapshot(interesting_only=True)
        self._refs.clear()
        lines: list[str] = []
        seen_counts: dict[tuple[str, str], int] = {}
        counter = 0

        def walk(node: dict[str, Any] | None, depth: int = 0) -> None:
            nonlocal counter
            if not node:
                return
            role, name = node.get("role", ""), (node.get("name") or "").strip()
            ref_tag = ""
            if role in INTERACTIVE_ROLES and name:
                counter += 1
                ref_id = f"e{counter}"
                nth = seen_counts.get((role, name), 0)
                seen_counts[(role, name)] = nth + 1
                self._refs[ref_id] = RefTarget(ref=ref_id, role=role, name=name, nth=nth)
                ref_tag = f" [ref={ref_id}]"

            if role != "WebArea":
                state_flags = [k for k in ("checked", "disabled", "expanded") if node.get(k)]
                flags = f" [{', '.join(state_flags)}]" if state_flags else ""
                lines.append(f'{"  " * depth}- {role} "{name}"{flags}{ref_tag}')
            for child in node.get("children", []):
                walk(child, depth + 1)

        walk(raw_tree)
        obs = BrowserObservation(
            url=self._page.url,
            title=await self._page.title(),
            ax_snapshot="\n".join(lines[:250]),  # Bounded to protect context window
            console_errors=list(self._console_errors),
            network_failures=list(self._network_failures),
            dialogs=list(self._dialogs),
        )
        self._console_errors.clear()
        self._network_failures.clear()
        self._dialogs.clear()
        return obs

    async def close(self) -> None:
        if self._context:
            await self._context.close()
        if self._browser:
            await self._browser.close()
        if self._pw:
            await self._pw.stop()
```

---

## 8. Key Takeaways & Quick Self-Check

- **Real browsers close the frontend feedback loop:** `curl` and unit tests miss runtime JS crashes, CSS overlaps, hydration warnings, and broken interactive flows.
- **Playwright + CDP is the standard stack:** CDP exposes low-level telemetry (console, network, AXTree, emulation); Playwright adds cross-browser auto-waiting, cheap isolated `BrowserContext`s, and deterministic route interception.
- **Default to AXTree + Element Refs; use Set-of-Mark vision on demand:** AXTree snapshots cut tokens ~10x and survive CSS refactors; SoM overlays give vision models discrete `[N]` targets for layouts and `<canvas>` UIs.
- **Bundle runtime telemetry automatically:** Surface `console` errors, `pageerror` traces, and `>= 400` network failures with auth/cookie headers redacted.
- **Treat every web page as hostile:** Enforce ephemeral zero-credential profiles, origin allowlists + SSRF blocks, human gates for auth/payments, and **subagent privilege separation** to break the Lethal Trifecta.

### Quick Self-Check

1. **Why does an Accessibility Tree snapshot with element refs (`ref=e5`) usually outperform both raw HTML dumps and raw pixel screenshots for browser agents?**
   <details>
   <summary>Show Answer</summary>
   Raw HTML dumps tens of thousands of tokens of nested decorative `<div>` and CSS noise (including invisible nodes), while raw screenshots require expensive multimodal inference and suffer from pixel coordinate drift. An **AXTree snapshot** strips away layout noise to expose only semantic roles, names, and states in a few hundred tokens, and deterministic element refs map cleanly to Playwright locators that survive CSS/layout refactors.
   </details>

2. **When is an Accessibility Tree snapshot *not* enough, and how does Set-of-Mark (SoM) help?**
   <details>
   <summary>Show Answer</summary>
   AXTree snapshots cannot detect visual bugs (overlapping text, broken images, bad contrast, clipped modals) and cannot see inside `<canvas>`/WebGL UIs or poorly built apps with unlabeled `<div onclick>` buttons. **Set-of-Mark** draws numbered bounding boxes (`[1]`, `[2]`, `[3]`) onto a viewport screenshot so a Vision-Language Model can inspect the actual rendered pixels and select a discrete mark ID instead of guessing fragile `(x, y)` coordinates.
   </details>

3. **Browsers already enforce the Same-Origin Policy (SOP). Why doesn't SOP stop an indirect prompt injection on a blog post from stealing data from a user's logged-in Gmail tab?**
   <details>
   <summary>Show Answer</summary>
   SOP prevents JavaScript *inside* `blog.example` from reading `mail.google.com` via `fetch()`. However, a browser automation agent drives the browser with **user-level control** (opening tabs, navigating, reading snapshots, clicking). If an indirect prompt injection tricks the LLM, the agent acts as a **confused deputy**: navigating to Gmail itself and reading the page with the user's cookies. That is why isolated zero-credential profiles and deterministic origin allowlists are mandatory.
   </details>

4. **Why do production harnesses often isolate browser automation inside a dedicated browser subagent instead of attaching browser tools directly to the main coding agent?**
   <details>
   <summary>Show Answer</summary>
   Two reasons: **security** and **context hygiene**. Putting the browser in a subagent with *no shell or host filesystem access* breaks the "Lethal Trifecta", even if a hostile webpage hijacks the browser subagent, it cannot read local secrets or run shell commands. It also keeps verbose page snapshots, screenshots, and multi-step UI exploration out of the parent coding agent's precious context window.
   </details>

---

[← 19. Model Context Protocol (MCP) Client Architecture](./19-model-context-protocol-mcp-client-architecture.md) | [Table of Contents](../README.md) | [21. OS-Level Sandboxing (macOS Seatbelt, Linux Bubblewrap/Landlock, Containers) →](../04-sandboxing-and-security/21-os-level-sandboxing-seatbelt-bubblewrap-landlock-containers.md)
