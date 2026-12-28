# ABCA Auto-Testing & Verification Guide

This document explains **why** we built automatic testing into ABCA, **how** it works in plain English, **what files** were added or changed, and **how** to use it on any repository.

> **Branch:** `feat/abca-auto-testing-suite` (created from `local/ollama-support`, based cleanly on `84bf63a1` in `/home/hp/abca`).

---

## 1. Why We Needed This

Before these changes, ABCA only checked `mise run build` and `mise run lint`. On real repositories that do not use `mise` (or have multiple languages):

1. **No test requirement:** Coding agents could edit production code without writing or running unit tests.
2. **No `.abca/verify.yaml` contract:** Teams had no standard place to declare exact test commands (`abca_testing.unit_tests`).
3. **No fallback for repos without config:** If a repo had no `TESTING.md` or `verify.yaml`, the agent had to guess commands — often wasting turns installing tools like `pytest`.
4. **False-green uncollected tests:** A test file placed outside `pytest.ini` `testpaths` (e.g., `jobfeed/tests/test_filters.py` when `testpaths = tests`) was silently skipped by pytest while exiting `0`.
5. **No automatic retry on test failure:** Post-agent test failures stopped immediately instead of running a bounded self-healing fix loop.
6. **Lost tests on timeout / max turns:** When an agent hit `MAX_TURNS`, `git add -u` silently dropped newly created untracked test files.
7. **Misleading PR status:** Repos without a `mise run lint` task printed `lint: PASS` in the PR body even when lint never ran.
8. **Security risk:** Reading `verify.yaml` from a pull request's own edits would allow an untrusted PR to inject shell commands into post-agent hooks.

---

## 2. How It Works (Step by Step)

1. **Repository setup (`head_sha_before`):**
   ABCA clones the repo, creates a working branch, and saves the original base commit SHA (`head_sha_before`).

2. **Find the testing plan (ABCA-first, strict `trusted_ref` order):**
   ABCA checks strictly from `head_sha_before` (never from unreviewed PR edits) in this priority order:
   - `.abca/verify.yaml`, `.abca/Verify.yaml`, `.abca/verify.yml`
   - `.abca/testing.yaml`, `.abca/testing.yml`, `.abca/testing`
   - `.aidlc/verify.yaml`, `.aidlc/Verify.yaml`, `.aidlc/verify.yml`
   - `verify.yaml`, `Verify.yaml`, `verify.yml`
   - `.psdlc/verify.yaml`, `.psdlc/Verify.yaml`

   Supported YAML format:
   ```yaml
   abca_testing:
     unit_tests:
       - python3 -m compileall -q app.py jobfeed tests
       - uv run --with-requirements requirements.txt --with pytest pytest -v
   ```
   *(Also accepts `unit_test`, `commands`, `tests`, top-level `unit_tests`, and `fast.commands`.)*

3. **Auto-infer if no `verify.yaml` exists:**
   ABCA scans the repo root and child/monorepo folders (`packages/`, `services/`, `apps/`) for:
   - `mise.toml` / `.mise.toml` (`mise run test`)
   - Node / JS / TS (`npm`, `yarn`, `pnpm`, or `bun` — skipping npm's `"no test specified"` placeholder)
   - Python (`uv run pytest`, `.venv/bin/pytest`, `uv run --with-requirements ... --with pytest pytest` inside containers without global `pytest`, or `python -m unittest discover` for `unittest`-only repos)
   - Go (`go test ./...`), Rust (`cargo test`), Java (`./mvnw test` / `mvn test` / `./gradlew test` / `gradle test`), and .NET (`dotnet test`)

   If still nothing is found, ABCA checks its built-in fallback contract at `agent/src/defaults/verify.yaml`.

4. **Give the agent the unified `TESTING.md` skill (Unit + Integration + E2E + Retry):**
   ABCA checks for `TESTING.md` (or `testing.md`, `.abca/TESTING.md`, `.aidlc/TESTING.md`). If the repo does not have one, ABCA uses its built-in [`agent/src/defaults/TESTING.md`](agent/src/defaults/TESTING.md) and `TESTING_SKILL_GUIDE` (**Plan → Generate → Execute → Retry → Diff Gate**):
   - **Testing Pyramid:** Tier 1 Unit (~80%, always required), Tier 2 Integration (~15%, routes/DB/queues/HTTP seams), Tier 3 E2E/Contract (~5%, UI journeys & CLI/script flows).
   - **Mock discipline:** Mock process boundaries only (HTTP, DB, queues, clock, SDKs) — never the unit under test, validator, or integration collaborators.
   - **No stdlib shadowing:** Never create Python packages under `os/`, `io/`, `json/`, or `test/`.
   - **Failure triage:** Classify every failure as **App bug** / **Missing UI hook** / **Test bug** / **Environment/infra fault** before editing.
   - Read-only review workflows skip this coding skill automatically.

5. **Save work safely (`ensure_committed`):**
   If the agent stops early or hits `MAX_TURNS`, the safety-net commit stages tracked changes **plus** newly created untracked unit-test files while leaving temp/build files out.

6. **Run every test command & guard against uncollected pytest files:**
   - Executes every resolved command sequentially and classifies each outcome: **`PASS`**, **`FAIL`**, **`TIMEOUT`**, **`ERROR (infra fault)`**, or **`NOT RUN (command could not run)`**.
   - **Uncollected `pytest` guard (`_find_uncollected_pytest_files`):** If `pytest` exits `0`, ABCA verifies every changed Python test file lives inside configured `testpaths` (`pytest.ini` / `pyproject.toml`) and appears in verbose `::` output — preventing silent false-green PRs.

7. **Bounded self-healing retry loop (`_retry_failed_unit_tests`):**
   - When tests genuinely fail (`passed=False`, not timed out, not infra fault, not cancelled), ABCA retries up to `ABCA_TEST_FIX_MAX_RETRIES` (default **`2`**, ceiling **`3`**, `0` disables).
   - The retry prompt includes exact **changed file paths (`Source:` / `Tests:`)** so even smaller local models (`qwen3:8b`) do not guess wrong filenames.
   - After each fix turn, runs `ensure_committed()` and re-runs **all** test commands until green or retries are exhausted.

8. **Check the diff & write an honest PR report:**
   - Compares changed executable source files against changed test files since `origin/<default_branch>`.
   - Prints `> **Warning (No Test Files Changed):** ...` when executable code changes without test updates; lists added/updated test files explicitly when present.
   - Reports inert `mise run lint` as **`NOT RUN (command could not run)`** instead of a fake `PASS`.

---

## 3. Files Added and Changed

### New Files (8)

- [`agent/src/testing_plan.py`](agent/src/testing_plan.py) — ABCA-first YAML loader, strict `trusted_ref` reader, `TESTING.md` finder, polyglot auto-inference, and fallback loader.
- [`agent/src/prompts/testing.py`](agent/src/prompts/testing.py) — Unified testing skill guide (**Plan → Generate → Execute → Retry → Diff Gate**).
- [`agent/src/defaults/TESTING.md`](agent/src/defaults/TESTING.md) — Built-in production-grade unified testing skill (Agent Skills frontmatter, Pyramid matrix, polyglot table, mock boundaries, failure triage, anti-patterns).
- [`agent/src/defaults/verify.yaml`](agent/src/defaults/verify.yaml) — Built-in fallback YAML contract.
- [`agent/tests/test_testing_plan.py`](agent/tests/test_testing_plan.py) — 29 unit tests covering YAML precedence, tamper blocking, polyglot inference, skill injection, runner classification, uncollected-pytest detection, self-healing retry loop, `ensure_committed`, diff feedback, and inert lint reporting.
- [`.abca/verify.yaml`](.abca/verify.yaml) — ABCA's own root verification contract (`mise //agent:test`, `//cdk:test`, `//cli:test`, `//web:test`).
- [`TESTING.md`](TESTING.md) — ABCA's own root testing guide.
- [`AUTO_TESTING_GUIDE.md`](AUTO_TESTING_GUIDE.md) — This plain-English guide and change log.

### Modified Files (10)

- [`agent/src/models.py`](agent/src/models.py) — Testing metadata fields on `RepoSetup` and `tests_passed` on `TaskResult`.
- [`agent/src/repo.py`](agent/src/repo.py) — Resolves and logs active testing guide and test commands during setup.
- [`agent/src/prompt_builder.py`](agent/src/prompt_builder.py) — Appends testing guidance to writable repo prompts only.
- [`agent/src/prompts/base.py`](agent/src/prompts/base.py), [`new_task.py`](agent/src/prompts/new_task.py), [`pr_iteration.py`](agent/src/prompts/pr_iteration.py), [`restack.py`](agent/src/prompts/restack.py) — Aligned mandatory test-generation rules across coding workflows.
- [`agent/src/post_hooks.py`](agent/src/post_hooks.py) — Sequential unit-test runner, `failure_output` tail capture (`1200` chars), `_read_pytest_testpaths()` / `_find_uncollected_pytest_files()`, untracked test preservation, test-diff feedback, and honest inert lint status.
- [`agent/src/pipeline.py`](agent/src/pipeline.py) — `_run_post_agent_unit_tests()` (with `changed_test_files`), `_max_test_fix_retries()`, `_build_unit_test_fix_prompt()` (with exact `Source:`/`Tests:` paths), `_retry_failed_unit_tests()` (`hc: HydratedContext | None`), and verdict merging.
- [`cdk/scripts/local-webhook-server.ts`](cdk/scripts/local-webhook-server.ts) — Updated `LOCAL_AGENT_STOP_HINT` so local runs write tests in the repo test directory, run mandatory test commands, and commit via `Bash`.

---

## 4. How to Use It on Any Repository

### Option A: Zero Config (Do Nothing)
Leave the target repo as-is. ABCA automatically uses its built-in unified `TESTING.md` skill and auto-infers test commands from project files.

### Option B: Explicit Repo Contract (Recommended)
Commit two small files to the target repo's default branch (`main`):
1. **`.abca/verify.yaml`** (or `.aidlc/verify.yaml` / `Verify.yaml`) listing every required command under `abca_testing.unit_tests`.
2. **`TESTING.md`** documenting exact commands, test layout, and isolation rules.

> **Security note:** Changes to `verify.yaml` only take effect in post-agent hooks **after** they are merged to `main`.

### Running Locally With Docker
```bash
cd ~/abca
pkill -f "local-webhook-server.ts" || true
REBUILD_IMAGE=1 LOCAL_REPOS="anupp29/beep-task,anupp29/life-is-a-race" ./cdk/scripts/local-webhook-up.sh
```

---

## 5. Change Log: What We Changed & Why

| Change | Why We Needed It |
|---|---|
| Switched ABCA root contract from `.aidlc/verify.yaml` → `.abca/verify.yaml` | ABCA is its own product, not PSDLC/AI-DLC; `.abca/` now takes highest precedence while still supporting `.aidlc/verify.yaml` and `Verify.yaml`. |
| Added `agent/src/testing_plan.py` (strict `trusted_ref` + polyglot inference) | Supports `abca_testing.unit_tests`, prevents untrusted PR command injection, and auto-discovers tests across 7+ ecosystems. |
| Added `uv run --with-requirements ... --with pytest pytest` fallback | Container runs `uv sync --frozen --no-dev` with no global `pytest`; avoids `exit 127` and wasted `pip install` turns. |
| Upgraded `agent/src/defaults/TESTING.md` to unified 3-tier skill | Combines Unit + Integration + E2E + Regression + Failure Triage + Retry in one concise `SKILL.md`-style guide (includes anti-patterns & no stdlib shadowing). |
| Added `_find_uncollected_pytest_files()` in `agent/src/post_hooks.py` | Caught live on `beep-task` PR #34: `jobfeed/tests/test_filters.py` sat outside `pytest.ini` `testpaths = tests` and silently exited `0` without running. |
| Added `_retry_failed_unit_tests()` in `agent/src/pipeline.py` | Automatically runs up to `2` bounded self-healing fix turns (`ABCA_TEST_FIX_MAX_RETRIES`, max `3`) on genuine test failures, skipping infra/timeout/cancelled runs. |
| Injected exact `Source:` / `Tests:` changed paths in `_build_unit_test_fix_prompt()` | Caught live on `beep-task` Issue #35: prevented `qwen3:8b` from hallucinating wrong filenames (`jobfeed/filter_by_companies.py` instead of `jobfeed/filters.py`). |
| Fixed `hc: HydratedContext \| None` annotation in `_retry_failed_unit_tests()` | Caught by `ty check` during full `mise //agent:quality` verification. |
| Updated `ensure_committed()` & inert lint status in `agent/src/post_hooks.py` | Preserves untracked test files on `MAX_TURNS` and reports inert lint honestly as `NOT RUN (command could not run)`. |
| Updated `LOCAL_AGENT_STOP_HINT` in `cdk/scripts/local-webhook-server.ts` | Restored after branching `feat/abca-auto-testing-suite` from `84bf63a1` so local runs write tests in `tests/`, verify, and commit via `Bash`. |

---

## 6. Verification Summary

- **`mise //agent:quality`:** `ruff check` (`167` files), `ruff format` (`167` files), `ty check` (`163` files), `vulture` (`58` files) all **PASS**; `pytest`: **`3717 passed, 15 skipped in 93.02s`**, **`92.19%` coverage** (required: `89%`).
- **`mise //cdk:eslint:check` & `mise //cdk:typecheck` (`608` files):** **PASS**.
- **`mise run check:hygiene` (`1491` files):** **PASS** (whitespace, EOF, merge conflicts, YAML, JSON).
- **Live end-to-end runs verified on `anupp29/beep-task`:**
  - **PR #37** (`jobfeed/grouping.py` + `tests/test_grouping.py`): zero test hints in issue prompt; `qwen3:8b` generated tests inside `tests/`, caught its own `NameError` on Turn #1, self-healed on Turn #2, passed pytest, and opened PR #37.
  - **Issue #35** (`jobfeed/filters.py` + `tests/test_filters.py`): proved bounded self-healing retry loop (`attempt 1/2` → `attempt 2/2`) fired live on real failures.
  - **PR #34**: exposed uncollected-pytest blind spot that drove `_find_uncollected_pytest_files()`.
