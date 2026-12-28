# ABCA Repository Testing Guide

## Verification Commands

Run workspace-scoped test suites via `mise` (never raw `jest` / `tsc` when a mise task exists):

- **Full build & verification:** `mise run build`
- **All lint + type checks:** `mise run lint`
- **Agent runtime (ruff + ty + vulture + pytest >= 89% cov):** `mise //agent:quality`
- **Agent unit tests only:** `mise //agent:test`
- **CDK tests:** `mise //cdk:test`
- **CLI tests:** `mise //cli:test`
- **Web console tests:** `mise //web:test`
- **Target single Python test file:** `uv run --directory agent pytest tests/test_testing_plan.py -q`

## Test Standards & Boundaries

- **Red-once rule (bug fixes):** Reproduce failures first in a targeted test before applying the fix; never weaken assertions or skip tests to force green.
- **Test layout:** Python tests under `agent/tests/`; TypeScript tests under `cdk/test/`, `cli/test/`, and `web/test/`.
- **Strict isolation:** Mock external AWS/GitHub/HTTP boundaries, never the unit under test.
- **Never commit secrets or fake 12-digit AWS account IDs:** Only use AWS placeholders (`123456789012`, `111122223333`, `444455556666`, `000000000000`).
- **Verification contract:** Explicit post-agent unit-test commands for this repository are declared in [.abca/verify.yaml](.abca/verify.yaml).
