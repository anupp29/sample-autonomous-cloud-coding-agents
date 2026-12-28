"""Built-in unified testing skill (Unit + Integration + E2E + Retry) for coding tasks."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from models import RepoSetup

DEFAULT_TESTING_GUIDE_PATH = Path(__file__).resolve().parents[1] / "defaults" / "TESTING.md"

TESTING_SKILL_GUIDE = """\
## Testing Skill — Unit, Integration, E2E & Self-Healing (Built-in)

Every coding change (new module, function, endpoint, handler, or bug fix) MUST \
automatically design, write, execute, and verify tests unless the change ONLY edits \
documentation or non-executable config — even when the issue prompt does NOT mention tests.

Follow **Plan -> Generate -> Execute -> Retry -> Diff Gate**:

1. **Plan & Generate tests across applicable tiers (from `TESTING.md` + `git diff`):**
   - **Unit (ALWAYS required):** happy path, each distinct validation failure rule kind, \
boundary values (empty, zero, single item, min, max, min-1, max+1, whitespace), \
auth/permission failures where applicable, and downstream failures using process-boundary \
mocks only (HTTP, DB, queues, clock, SDKs) — never mock the unit under test, validator, \
or pure functions.
   - **Integration (when touching routes, DB, queues, HTTP, or multi-module seams):** \
exercise real serialization, routing, status codes, and error mapping with test clients, \
emulators, or wire-level stubs — never fake a downstream to pretend an integration works.
   - **E2E / Contract (when touching UI journeys or CLI/script flows):** test end-to-end \
flows with stable role/`data-testid` locators and state waits (never sleeps), or \
non-interactive piped stdin invocations asserting exit codes and output.
   - Place tests in the repository's existing layout (`tests/test_*.py` for \
pytest/unittest, `*.test.ts`/`*.spec.ts`/`__tests__/` for Jest/Vitest, `*_test.go` \
for Go, `*Test.java` for JUnit, `*Tests.cs` for .NET).
   - Use **Arrange / Act / Assert**, descriptive behavior-based names, and table-driven \
cases (`@pytest.mark.parametrize`, `it.each`, Go subtests, `@ParameterizedTest`). \
Keep tests free of branching logic or loops computing expectations.
   - Never shadow standard-library module names when creating new packages \
(e.g., do not create Python packages under `os/`, `io/`, `json/`, or `test/`).
2. **Execute new + all existing prior tests verbatim:**
   - When `Mandatory test command(s)` is listed below, run that **exact** command \
verbatim — do NOT run bare `pytest` or manual `pip install` / `npm install -g` \
when a `uv run ...` or project-local runner is already supplied.
   - Only initialize a runner when `Mandatory test command(s)` says none is configured yet.
3. **Self-healing retry loop on failure:**
   - Inspect the traceback/output, fix the root cause in code (never weaken/skip/delete \
assertions), and re-run **all** failing + prior test commands until exit code `0`.
4. **Strict anti-pattern guardrails (never do these):**
   - Never weaken, delete, or skip (`skip` / `xfail` / `.skip`) assertions to force \
tests green — fix the implementation code when a test fails.
   - Never hardcode return values to satisfy assertions, never embed literal `\\n` \
escape sequences into single-line `Edit` replacements, and never report tests as \
passing without actually executing the runner and confirming exit code `0`.
5. **Diff Gate before commit:**
   - Confirm every modified executable source file has corresponding tests \
and run `git add <new_or_modified_test_files>` together with your code changes.\
"""


def load_default_testing_guide() -> str:
    """Return built-in ``defaults/TESTING.md`` content, falling back to inline constant."""
    try:
        if DEFAULT_TESTING_GUIDE_PATH.is_file():
            text = DEFAULT_TESTING_GUIDE_PATH.read_text(encoding="utf-8").strip()
            if text:
                return text
    except OSError:
        pass
    return TESTING_SKILL_GUIDE


def render_testing_guidance(setup: RepoSetup | None) -> str:
    """Build the repo-specific testing block appended to coding prompts."""
    parts = [TESTING_SKILL_GUIDE]
    if setup is None:
        return parts[0]

    details: list[str] = []
    if setup.testing_guide_path:
        details.append(
            f"- **Repo testing guide:** `{setup.testing_guide_path}` — read and follow "
            "its instructions before finishing."
        )
    else:
        details.append(
            "- **Repo testing guide:** None in repository — follow the ABCA built-in "
            "unified `TESTING.md` skill above (Unit + Integration + E2E + Retry)."
        )
    if setup.unit_test_commands:
        joined = ", ".join(f"`{cmd}`" for cmd in setup.unit_test_commands)
        source_label = setup.test_commands_source or "discovered"
        details.append(
            f"- **Mandatory test command(s) ({source_label})** — run verbatim "
            f"(do NOT run bare `pytest` or manual `pip install` first): {joined}"
        )
    else:
        details.append(
            "- **Mandatory test command(s):** None configured yet — initialize and run "
            "the native project runner (e.g., `pytest` or `npm test`) for the tests you add."
        )
    if setup.test_config_error:
        details.append(f"- **Warning parsing repo verify config:** {setup.test_config_error}")

    if details:
        parts.append("### Repository test configuration\n\n" + "\n".join(details))
    return "\n\n".join(parts)
