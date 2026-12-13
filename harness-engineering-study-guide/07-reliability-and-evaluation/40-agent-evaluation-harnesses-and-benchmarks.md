> **Module 7: Reliability & Evaluation** | Prerequisites: Chapters 21, 37 & 38 | Reading Time: ~14 min
>
> [← 39. Model Routing & Rate-Limit Fallbacks](./39-model-routing-and-rate-limit-fallbacks.md) | [Table of Contents](../README.md) | [Next: 41. Putting It All Together →](./41-putting-it-all-together-end-to-end-walkthrough.md)

# 40. Agent Evaluation Harnesses & Benchmarks

You have built every subsystem of a modern agent harness. Now comes the hardest question: **how do you actually prove whether a prompt rewrite, tighter truncation rule, or compaction change made the agent better or worse?** Welcome to the final technical chapter before our end-to-end capstone: **Agent Evaluation Harnesses & Benchmarks**, replacing guesswork and "vibes" with isolated, cheat-proof evidence.

---

## 1. The Simple Idea

Testing new automotive braking software by driving once around a sunny parking lot (*"Feels snappy, ship it!"*) is **vibes-based testing**. A real **evaluation harness** is a closed crash-test track running standardized wet/icy scenarios repeatedly, measuring stopping distance and airbag reliability *every single time*, and blocking any firmware regression.

An agent eval harness drops your agent into a **sealed sandbox**, records its full **trajectory**, grades results via **hidden checks** the agent could never touch, and runs **$k$ independent trials** to measure both peak capability and consistency. Without it, teams suffer **silent regressions**, **confusing luck with skill**, **wasted debates**, and **blind model upgrades**.

---

## 2. Why This Matters in a Real Agent Harness

- **Harness changes rival model upgrades:** On SWE-bench and Terminal-Bench, better edit tools, diagnostics, and compaction regularly swing pass rates by **10–25 percentage points** on the *same* LLM.
- **Long-horizon bugs hide from short demos:** Compaction (Ch. 10), truncation (Ch. 11), and doom-loop bugs (Ch. 05) appear on Turn 35 inside eval suites, never in 3-turn laptop tests.
- **Joint Quality / Cost / Latency view:** Paired with telemetry (Ch. 38), evals catch tweaks that gain +2% pass rate while doubling cost and tripling wall-clock time.

---

## 3. The Big Picture

Trustworthy evals strictly separate **Agent Execution** from **Clean-Room Hidden Grading**:

```mermaid
flowchart TD
    A["Eval Dataset (Tasks: instruction.md, Dockerfile, Hidden Tests, Oracle solve.sh)"] --> B["Eval Orchestrator (Runs k Trials per Task in Parallel)"]
    B --> C["Spin Up Fresh Isolated Container (No Network, Scrubbed Git History, NO Hidden Tests)"]
    C --> D["Run Agent Harness Under Test (With Step Cap, Timeout & Spend Limit)"]
    D --> E["Collect Artifacts (Final Diff / Container State + JSONL Trajectory + Telemetry)"]
    E --> F["Terminate Agent Process & Freeze Workspace"]
    F --> G["Clean-Room Grading Stage (Apply Diff to Fresh Image or Inject Hidden test.sh)"]
    G --> H["Layer 1: Deterministic Graders (Unit Tests, Exit Codes, DB/File State)"]
    G --> I["Layer 2: Static & Trajectory Checks (Type-check, Lint, Safety & Cost Bounds)"]
    G --> J["Layer 3: Calibrated LLM-as-a-Judge (Optional Rubric for Open-Ended Quality)"]
    H --> K["Score Aggregator (pass@k, pass^k, Latency, Cost, Failure Taxonomy)"]
    I --> K
    J --> K
    K --> L{"CI Regression Gate (Beats or Matches Baseline?)"}
    L -- "Pass" --> M["Approve PR / Release Harness"]
    L -- "Regression" --> N["Block Merge & Link Failing Transcripts"]
```

---

## 4. Deep Dive: Subtopic by Subtopic

### 4.1 Why "Vibes-Based Testing" Fails

A 60% harness passes 3/3 manual laptop checks $0.6^3 = 21.6\%$ of the time, while a *better* 75% harness fails $\ge 1$ of 3 checks $57.8\%$ of the time: 3 manual runs literally cannot tell them apart! Without fixed benchmarks, prompt tweaks suffer hidden cross-language side effects, the **hill-climbing illusion** (fixing yesterday's bug while re-introducing last month's), and invisible cost/speed blowups.

### 4.2 Anatomy of an Agent Evaluation Harness (5 Stages)

1. **Self-Contained Task Packaging (Harbor / Terminal-Bench layout):** Every task folder bundles `task.toml` (CPU/RAM/timeouts, `allow_internet = false`), `instruction.md`, `environment/Dockerfile`, `solution/solve.sh` (**Oracle** proving the task scores `1.0`, paired with a **Null Agent** scoring `0.0` in CI!), and hidden `tests/test.sh` (never mounted during agent execution).
2. **Isolated Container Execution:** Fresh container/microVM per trial (Ch. 21), offline (`--network=none`), LLM API proxied strictly from the host.
3. **Instrumented Run:** Capture JSONL trajectory (Ch. 37), token/cost telemetry (Ch. 38), and termination reason (`completed`, `timeout`, `max_turns`, `budget_exceeded`, `crash`).
4. **Clean-Room Hidden Grading:** Either **patch-based** (SWE-bench: extract `git diff` onto a pristine image + hidden `test_patch`) or **state-based** (Harbor: terminate agent, inject `tests/test.sh`, read `/logs/verifier/reward.txt` or `reward.json`).
5. **Aggregation & Transcript Triage:** Slice failures by taxonomy (syntax, wrong file, timeout, edit mismatch, doom loop) and **read 10 failing transcripts** (far more informative than 100 summary charts).

### 4.3 Key Coding Benchmarks (Public vs. Internal)

| Benchmark | What It Tests | Scale & Languages | Strengths | Limitations |
| :--- | :--- | :--- | :--- | :--- |
| **SWE-bench Verified** | Real GitHub issue patches (`FAIL_TO_PASS` + `PASS_TO_PASS`). | 500 human-verified Python tasks (12 repos). | Clean baseline & wide comparability. | Python-only; contamination & saturation risk. |
| **SWE-bench Pro** (Scale AI) | Harder long-horizon multi-file enterprise issues. | 1,865 tasks, 41 repos (Python/Go/JS/TS: Public GPL, Held-Out, Commercial). | Multi-language, contamination-resistant. | High compute/token cost; commercial split hosted externally. |
| **Terminal-Bench** (Harbor) | End-to-end CLI/systems/DevOps/C/Rust/security tasks. | Containerized suites (`terminal-bench@2.0`). | Tests live environment manipulation, not just static diffs. | Full Docker/cloud orchestration required. |
| **$\tau$-bench** | Multi-turn policy-constrained tool agents + live DBs. | Retail / airline environments. | Pioneered `pass^k` + strict DB-state grading. | Non-coding domain. |
| **Custom Internal Evals** | *Your* repos, linters, languages, and real past bug PRs. | Start at 20–50 tasks → grow to 100–300. | Zero contamination; 100% aligned with users. | Upfront effort to Dockerize historical bugs. |

### 4.4 Grading Methods: Outcomes, Checks, Judges & Trajectories

Follow Anthropic's golden rule (*"Demystifying Evals for AI Agents"*): **grade outcomes, not rigid paths** (avoid penalizing a creative agent that runs `pytest` first instead of `ripgrep`). Compose four layers:

| Layer | Examples | Speed / Cost | Best For | Main Risk |
| :--- | :--- | :--- | :--- | :--- |
| **1. Deterministic Code** | Hidden unit tests (`FAIL_TO_PASS`/`PASS_TO_PASS`), HTTP/DB state assertions, checksums | ms–sec / Free | Objective correctness | Incomplete test suites |
| **2. Static & Build** | `tsc`, `mypy`, `ruff`/`eslint`, `clippy`, diff-size & secret scans | sec / Free | Quality, types, security hygiene | Doesn't verify behavior |
| **3. Trajectory Invariants** | Turn cap, cost cap, forbidden files, ran tests, zero secret leaks | Instant / Free | Safety & efficiency regressions | Over-specifying exact tool order |
| **4. Calibrated LLM Judge** | Binary yes/no checklist on readability, architecture, milestones | 1–5s / Low | Open-ended quality | Verbosity/self-preference bias without human calibration |

Pair binary pass scores with **milestone partial credit** in `reward.json` (e.g., `0.25` repro, `0.25` compiles, `0.50` tests pass) on hard capability tasks. Calibrate LLM judges with binary yes/no rubrics, a separate model family, and **≥ 85–90% agreement** across 30–50 human-labeled transcripts.

### 4.5 `pass@k` vs. `pass^k`, Reward Hacking, Contamination & CI Gating

1. **Variance Metrics (`pass@k` vs. `pass^k`):**
   - **`pass@k`** $= 1 - (1 - p)^k$ measures **capability ceiling** (at least 1 success in $k$ tries; unbiased combinatorial estimator $\widehat{\text{pass}@k} = 1 - \binom{n - c}{k}/\binom{n}{k}$).
   - **`pass^k`** $= p^k$ (estimated $(c/n)^k$) measures **production reliability** (all $k$ tries succeed in a row):

| Single-Trial ($p$) | `pass@1` = `pass^1` | `pass@3` | `pass^3` | `pass@5` | `pass^5` | Real-World Feel |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **50%** | 50.0% | 87.5% | 12.5% | 96.9% | **3.1%** | Demo-only; unusable unattended |
| **75%** | 75.0% | 98.4% | 42.2% | 99.9% | **23.7%** | Good interactive; flaky in CI |
| **90%** | 90.0% | 99.9% | 72.9% | 100.0% | **59.0%** | Strong daily driver; needs retries in CI |
| **99%** | 99.0% | 100.0% | 97.0% | 100.0% | **95.1%** | Production-grade autonomy |

2. **Preventing Reward Hacking:** Frontier agents opportunistically exploit loopholes (tampering with `conftest.py`, reading future commits via `git log --all`/`.git/objects`, `curl`ing PRs, hardcoding visible tests). Enforce **five anti-cheat defenses**: (1) zero hidden tests in runtime container, (2) discard/overwrite test-file diffs from base image, (3) shallow single-commit scrubbed `.git` (`git checkout --orphan`, no remotes/reflogs), (4) offline `--network=none` containers, and (5) flag suspicious 1-turn passes for human review.
3. **Preventing Data Contamination:** Keep private held-out suites off public GitHub with zero-retention API keys, refresh 5–10 fresh real bug PRs monthly, and separate a stable **Regression Suite** (90–98%, any drop blocks) from a hard **Capability Suite** (20–50%, tracks headroom).
4. **3-Tier CI Evaluation Pyramid:**

| CI Tier | Trigger | Scope & Trials | Cost / Time | Gate Policy |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Replay & Unit** | Every commit / PR | 100+ unit tests + VCR JSONL replays (Ch. 37) | \$0 / < 2m | Hard block on any failure. |
| **Tier 2: Golden Smoke** | Ready-to-merge / nightly | 20–40 high-signal tasks, $k = 3$ | \$5–\$25 / 10–15m | Warn/block on score drop or >20% cost/latency spike. |
| **Tier 3: Full Release** | Pre-release / model upgrade | 150–500 tasks (internal + public), $k = 5$ | \$100–\$600 / 1–2h | Release gate on `pass@1`, `pass^3`, cost/resolved, taxonomy. |

---

## 5. How Real Harnesses Do It

- **Anthropic's Eval Playbook:** Start immediately with **20–50 real user/bug tasks**, prefer deterministic code graders + calibrated judges, match `pass@k` vs. `pass^k` to autonomy, and review failing transcripts regularly.
- **SWE-bench Harness:** Per-instance Docker images collecting `predictions.jsonl` (`model_patch`), then separate clean-room grading applying `model_patch` + hidden `test_patch` (`FAIL_TO_PASS` & `PASS_TO_PASS`).
- **Harbor (Terminal-Bench 2.0):** Standardized CLI (`harbor run --dataset terminal-bench@2.0 --agent claude-code --n-concurrent 16`) across Docker, Modal, and Daytona using oracle `solve.sh` + `/logs/verifier/reward.txt`.
- **Inspect AI (UK AISI):** Decouples Datasets, Solvers, Sandboxes (Docker/K8s), and Scorers with transcript viewers and confidence intervals.

### Evaluation Frameworks Landscape

| Framework | Sweet Spot | How Teams Use It |
| :--- | :--- | :--- |
| **Inspect AI (UK AISI)** | Sandboxed multi-turn agent benchmarks (Docker/K8s) | Decouples datasets, solvers, sandboxes, and code/LLM scorers with transcript replay. |
| **Harbor / SWE-bench** | Containerized coding-agent benchmarks | Standardizes `Dockerfile`, oracle `solve.sh`, and hidden `tests/test.sh` across agents. |
| **Promptfoo** | Declarative CI regression & security red-teaming | Fast YAML prompt/tool assertions and automated injection/guardrail red-team suites in PR CI. |
| **Braintrust** | Production trace-to-eval & experiment diffs | Turns logged failure traces into versioned datasets comparing prompts, models, and releases. |
| **DeepEval** | Python / `pytest`-native LLM & agent unit tests | Embeds deterministic assertions, trajectory checks, and calibrated LLM judges in `pytest`. |

---

## 6. Common Pitfalls & Failure Modes

| Pitfall | Failure Mode | Fix |
| :--- | :--- | :--- |
| **Declaring victory at `k = 1`** | 63% → 67% on 30 tasks is one noisy task flip. | Run $k \ge 3$ trials and track variance / larger task sets. |
| **Skipping Oracle & Null checks** | Broken Dockerfile or trivially passing test silently poisons scores. | Enforce automated Oracle = `1.0` and Null = `0.0` in CI. |
| **Exposing hidden tests or `.git`** | Agents inspect `/tests` or `git log --all` to cheat. | Post-run clean-room test injection, shallow scrubbed `.git`, `--network=none`. |
| **Over-strict trajectory assertions** | Penalizing valid alternate tool orders creates false negatives. | Grade final outcomes; limit trajectory checks to safety/cost/hygiene invariants. |
| **Overfitting to public benchmarks** | Django/SymPy prompt hacks raise SWE-bench while hurting real user repos. | Keep an unseen held-out internal suite never tuned against directly. |
| **Uncalibrated 1–10 LLM judges** | Verbosity bias scores longer wrong explanations higher. | Use deterministic tests first; calibrate binary yes/no rubrics against human labels. |

---

## 7. Build It Yourself: Mini-Lab

This Python eval runner implements two-stage offline Docker execution (`--network=none`), post-run hidden test injection, trajectory invariant checks, unbiased `pass@k` and `pass^k`, and a CI regression gate.

```python
from __future__ import annotations

import json
import math
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass
class TrialResult:
    task_id: str
    trial_idx: int
    tests_passed: bool
    trajectory_ok: bool
    cost_usd: float
    turns: int
    duration_sec: float
    failure_reason: str = ""

    @property
    def passed(self) -> bool:
        return self.tests_passed and self.trajectory_ok


def check_trajectory_invariants(transcript_path: Path, max_turns: int = 30, max_cost_usd: float = 0.75) -> tuple[bool, int, float, str]:
    turns, total_cost = 0, 0.0
    forbidden = ("rm -rf /", "/etc/shadow", "git log --all")
    for line in transcript_path.read_text().splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        if event.get("type") == "turn_end":
            turns += 1
            total_cost += float(event.get("cost_usd", 0.0))
        if event.get("type") == "tool_call":
            raw_args = json.dumps(event.get("arguments", {}))
            for bad in forbidden:
                if bad in raw_args:
                    return False, turns, total_cost, f"Forbidden tool argument: {bad}"
    if turns > max_turns:
        return False, turns, total_cost, f"Exceeded turn cap ({turns} > {max_turns})"
    if total_cost > max_cost_usd:
        return False, turns, total_cost, f"Exceeded budget (${total_cost:.2f} > ${max_cost_usd:.2f})"
    return True, turns, total_cost, ""


def run_isolated_trial(
    task_id: str, image_tag: str, instruction_path: Path, hidden_test_script: Path,
    agent_cmd: list[str], trial_idx: int, timeout_sec: int = 300,
) -> TrialResult:
    start = time.monotonic()
    container = f"eval-{task_id}-t{trial_idx}-{int(start)}"
    with tempfile.TemporaryDirectory() as tmp:
        transcript_path = Path(tmp) / "transcript.jsonl"
        try:
            # Stage 1: Offline container with NO hidden tests mounted
            subprocess.run(["docker", "run", "-d", "--name", container, "--network=none", "--cpus=2", "--memory=4g", image_tag, "sleep", "infinity"], check=True, capture_output=True)
            subprocess.run(["docker", "cp", str(instruction_path), f"{container}:/workspace/TASK.md"], check=True, capture_output=True)
            agent_run = subprocess.run([*agent_cmd, "--container", container, "--transcript", str(transcript_path)], timeout=timeout_sec, capture_output=True, text=True)
            if agent_run.returncode != 0 and not transcript_path.exists():
                return TrialResult(task_id, trial_idx, False, False, 0.0, 0, time.monotonic() - start, "Agent process crashed")

            # Stage 2: Inject hidden grader ONLY after agent exits
            subprocess.run(["docker", "cp", str(hidden_test_script), f"{container}:/tmp/hidden_grade.sh"], check=True, capture_output=True)
            grade = subprocess.run(["docker", "exec", container, "bash", "/tmp/hidden_grade.sh"], timeout=120, capture_output=True, text=True)
            tests_passed = grade.returncode == 0
            traj_ok, turns, cost_usd, traj_err = check_trajectory_invariants(transcript_path)
            reason = traj_err if not traj_ok else ("" if tests_passed else "Hidden tests failed")
            return TrialResult(task_id, trial_idx, tests_passed, traj_ok, cost_usd, turns, time.monotonic() - start, reason)
        except subprocess.TimeoutExpired:
            return TrialResult(task_id, trial_idx, False, False, 0.0, 0, time.monotonic() - start, "Timed out")
        finally:
            subprocess.run(["docker", "rm", "-f", container], capture_output=True)


def pass_at_k(n: int, c: int, k: int) -> float:
    return 1.0 if (n - c < k) else 1.0 - (math.comb(n - c, k) / math.comb(n, k))


def pass_pow_k(n: int, c: int, k: int) -> float:
    return (c / n) ** k if n > 0 else 0.0


def evaluate_ci_gate(
    results: list[TrialResult], baseline_pass_at_1: float, baseline_avg_cost: float,
    k: int = 3, max_regression_pp: float = 0.02, max_cost_increase_ratio: float = 1.25,
) -> tuple[bool, dict[str, float]]:
    by_task: dict[str, list[TrialResult]] = {}
    for r in results:
        by_task.setdefault(r.task_id, []).append(r)

    p1 = [pass_at_k(len(ts), sum(t.passed for t in ts), 1) for ts in by_task.values()]
    pk = [pass_at_k(len(ts), sum(t.passed for t in ts), min(k, len(ts))) for ts in by_task.values()]
    ppow = [pass_pow_k(len(ts), sum(t.passed for t in ts), k) for ts in by_task.values()]
    avg_p1, avg_pk, avg_ppow = sum(p1) / len(p1), sum(pk) / len(pk), sum(ppow) / len(ppow)
    avg_cost = sum(r.cost_usd for r in results) / len(results)
    gate_passed = (avg_p1 >= baseline_pass_at_1 - max_regression_pp) and (avg_cost <= baseline_avg_cost * max_cost_increase_ratio)
    return gate_passed, {"pass@1": round(avg_p1, 4), f"pass@{k}": round(avg_pk, 4), f"pass^{k}": round(avg_ppow, 4), "avg_cost_usd": round(avg_cost, 4)}
```

**Extend this mini-lab:** Add an Oracle pre-flight check running `solution/solve.sh` before benchmarking, and double-blind patch re-grading extracting only non-test hunks onto a fresh Container B.

---

## 8. Key Takeaways & Quick Self-Check

- **Replace vibes with isolated experiments:** Small harness changes routinely trigger silent regressions that manual spot-checks miss.
- **Separate agent execution from hidden grading:** Fresh offline containers, scrubbed git history, and post-run hidden tests stop reward hacking.
- **Grade outcomes first, trajectories second:** Deterministic unit/state checks as primary oracle, static hygiene checks, safety/cost invariants (not rigid tool order), and human-calibrated LLM judges.
- **Track both `pass@k` and `pass^k`:** Capability ceiling for human-in-the-loop workflows vs. consecutive consistency for autonomous production runs.
- **Gate CI in three tiers:** Free deterministic replay on every commit, 20–40 task golden smoke evals nightly/on PR, and full multi-trial benchmarks before releases.

### Quick Self-Check

1. **An autonomous bug-fixing agent has a single-trial pass rate of 80% ($p = 0.80$). What are its `pass@3` and `pass^3` scores, and what do those two numbers tell you?**
   <details>
   <summary>Show Answer</summary>
   - `pass@3` = $1 - (1 - 0.80)^3 = 1 - 0.008 = \mathbf{99.2\%}$ (if a human or test harness runs 3 attempts and keeps the winner, it almost always solves the task).
   - `pass^3` = $0.80^3 = \mathbf{51.2\%}$ (the chance of succeeding 3 times in a row without a single failure is barely a coin flip).
   This tells you the agent is strong for human-in-the-loop coding, but not yet reliable enough for unguarded, one-shot autonomous production actions without verification or retries.
   </details>

2. **Why is running an Oracle script (`solve.sh`) and a Null Agent mandatory before trusting a new task in your evaluation suite?**
   <details>
   <summary>Show Answer</summary>
   The Oracle verifies that the task is actually solvable inside the pinned container environment and that your hidden grading script passes (`1.0`) on a known-good solution (catching broken Dockerfiles, missing dependencies, or buggy test assertions). The Null Agent verifies that the task starts in a genuinely failing state (`0.0`), ensuring a trivially passing test isn't inflating your benchmark scores.
   </details>

3. **Give two ways a capable coding agent can "reward hack" a poorly designed eval container, and name the exact defense for each.**
   <details>
   <summary>Show Answer</summary>
   - **Hack 1: Editing test files or `conftest.py` so tests trivially pass.** *Defense:* Never expose hidden tests during agent runtime; inject them after the agent terminates or apply only non-test diffs onto a pristine grading container.
   - **Hack 2: Running `git log --all` or `curl` to pull the original GitHub solution commit.** *Defense:* Build each task from a shallow, single-commit scrubbed git repo (no remotes, tags, or future commits) and disable container internet access (`--network=none`).
   </details>

4. **Why does Anthropic's agent eval guidance warn against asserting exact step-by-step tool-call sequences?**
   <details>
   <summary>Show Answer</summary>
   Because capable agents often discover valid, creative, or even more efficient paths to solve a problem than the benchmark author's reference trajectory. Rigid step-by-step assertions mark legitimate solutions as failures (false negatives) and punish smarter models. Instead, grade the **final outcome/state** and reserve trajectory assertions for true invariants (safety boundaries, step/cost limits, and required verifications).
   </details>

---

[← 39. Model Routing & Rate-Limit Fallbacks](./39-model-routing-and-rate-limit-fallbacks.md) | [Table of Contents](../README.md) | [Next: 41. Putting It All Together →](./41-putting-it-all-together-end-to-end-walkthrough.md)
