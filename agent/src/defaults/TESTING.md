---
name: abca-testing-strategy
description: >-
  Unified production testing skill for ABCA coding agents — automatically
  plans, generates, executes, and retries Unit, Integration, and E2E tests
  alongside every executable code change, even when the issue prompt does not
  mention tests.
---

# Unified Testing Strategy (`TESTING.md`)

This default skill applies automatically whenever a target repository does not provide its own `TESTING.md`. The repository's `.abca/verify.yaml` (or `.aidlc/verify.yaml` / `verify.yaml`) is the authority for deterministic verification commands.

## Core Principles (The Iron Laws)

1. **No untested executable change:** Every new or modified function, endpoint, handler, CLI command, UI journey, or bug fix MUST include tests — even if the issue prompt never mentions tests. (Pure docs/config-only edits are exempt.)
2. **Test state and contracts, not implementation details:** Assert on return values, HTTP status codes, response shapes, and observable side effects — not private helpers or call counts (unless *not calling* a downstream is the requirement).
3. **Regression-first:** Every bug fix MUST reproduce the failure before fixing it (Red -> Green -> Verify), and ALL existing prior tests must stay green.
4. **Never pass by hiding failure:** An unrun or skipped tier is reported honestly as `NOT RUN`, never as `PASS`.

---

## Testing Pyramid & Tier Decision Matrix

| Tier | Target Share | Speed | When It Applies | Isolation Rule |
|---|---|---|---|---|
| **Tier 1 — Unit Tests** | ~80% | ms | **Always** for any executable code change | Single process; zero network, DB, or real filesystem I/O |
| **Tier 2 — Integration Tests** | ~15% | sec | Changes touching API routes, DB queries, queues, external HTTP, or multi-module seams | Real test client, local emulator/SQLite, or wire-level stub — **never** mock the service under test |
| **Tier 3 — E2E / Contract Tests** | ~5% | sec–min | Critical user-facing UI journeys or end-to-end CLI/script flows | Real rendered flow (Playwright) or non-interactive piped CLI invocation |

---

## Workflow: Plan -> Generate -> Execute -> Retry -> Diff Gate

### 1. Plan from the Diff (`git diff`)
Before writing assertions, list every added/modified public unit, route, branch, and error path:

- **Unit cases (mandatory):**
  - Happy path
  - Each distinct validation failure **rule kind** (not redundant copies of the same rule)
  - Authorization / permission failure where applicable
  - Downstream / external I/O failure (timeout, 5xx, malformed response)
  - Boundary values (`empty`, `0`, single item, `min`, `max`, `min-1`, `max+1`, leading/trailing whitespace)
  - Every concrete example in the issue or design doc becomes a fixture
- **Integration cases (when seams are touched):** verify serialization, headers, status codes, and error mapping across real collaborators.
- **E2E / Contract cases (when journeys or scripts are touched):** cover one case per scenario category (happy path + key error class), not exhaustive field matrices.

### 2. Generate Clean, Deterministic Tests

| Ecosystem | Typical Location | Table-Driven Idiom | Non-Interactive Command |
|---|---|---|---|
| **Python (`pytest`)** | `tests/test_*.py` | `@pytest.mark.parametrize` | `uv run --with-requirements requirements.txt --with pytest pytest -v` (or repo command) |
| **Python (`unittest`)** | `tests/test_*.py` | `with self.subTest(...)` | `python3 -m unittest discover -s tests -v` |
| **JS / TS (Jest / Vitest)** | `*.test.ts`, `*.spec.ts`, `__tests__/` | `it.each([...])` | `npm test -- --watchAll=false` / `yarn test` / `pnpm test` |
| **UI E2E (Playwright)** | `e2e/*.spec.ts` | Journey specs | `CI=1 npx playwright test` |
| **Go** | `*_test.go` | Slice + `t.Run(tc.name, ...)` | `go test ./...` |
| **Rust** | `#[cfg(test)]` / `tests/` | Helper table loop | `cargo test` |
| **Java (JUnit)** | `src/test/.../*Test.java` | `@ParameterizedTest` | `./mvnw test` / `./gradlew test` |
| **.NET** | `*Tests.cs` | `[Theory]` / `[InlineData]` | `dotnet test` |

**Authoring rules:**
- **Arrange / Act / Assert** — visually separated, one behavior per test, named as a behavior sentence (`rejects_empty_burst_times`, not `test1`).
- **No logic in tests:** no conditionals, loops computing expected values, or `try/except` swallowing failures.
- **Deterministic & independent:** freeze clocks, seed randomness, reset shared doubles, zero sleeps (`waitForTimeout` is banned in UI tests; wait on state/role/`data-testid`). No real credentials or committed `storageState`.
- **Mock boundary discipline:**

| Safe to Mock (Process Boundary) | Never Mock |
|---|---|
| Outbound HTTP / third-party SDKs | The unit under test |
| DB driver / message queue / object storage | Schema / input validator |
| Clock, randomness, UUID generation | Pure functions & domain types |
| — | Collaborators when the test *is* an integration test |

- **Never shadow stdlib module names** when creating new packages or folders (e.g., never create Python packages inside `os/`, `io/`, `json/`, or `test/`).

### 3. Execute New + All Existing Prior Tests (Verbatim)
- Run the exact command(s) resolved from `.abca/verify.yaml`, `.aidlc/verify.yaml`, `verify.yaml`, or polyglot auto-inference verbatim.
- Confirm **both** newly added tests **and** all existing prior repository tests exit `0`.
- Do NOT run manual `pip install`, `npm install -g`, or bare `pytest` when a runnable runner command is already supplied.

### 4. Failure Triage & Self-Healing Retry Loop
On **any** failure (new or prior test), classify the root cause **before** editing:

| Failure Class | Action |
|---|---|
| **App bug** | Fix the production implementation; keep the test strict. |
| **Missing UI/test hook** | Add a stable `data-testid` or accessible role/name to the component. |
| **Test bug** (genuinely wrong expectation) | Fix the assertion and explain why in the PR summary. |
| **Environment / infra fault** (missing binary, network/OOM) | Stop retrying and report the exact blocker honestly — never paper over it. |

Re-run the failing test, then re-run **all** prior + new test commands until exit code `0` (within the bounded retry budget).

### 5. Diff Gate Before Commit
- Verify every added/modified executable source file has corresponding tests.
- Explicitly `git add` newly created test files alongside production code changes before committing.

---

## Forbidden Anti-Patterns

- Never weaken, delete, `.only`, or skip (`skip` / `xfail` / `.skip`) assertions to force tests green.
- Never write trivial tests that pass even if the implementation is deleted.
- Never fake a downstream dependency to make an integration or E2E test pass.
- Never hardcode return values to satisfy assertions.
- Never embed literal `\n` escape text inside single-line code edits.
- Never claim tests passed without actually running the command and observing exit code `0`.
