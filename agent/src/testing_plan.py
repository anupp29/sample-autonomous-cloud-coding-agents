"""Repository testing contract loader, guide discovery, and command auto-inference.

Supports explicit YAML verification contracts (``.abca/verify.yaml``,
``.abca/testing.yaml``, ``.aidlc/verify.yaml``, ``verify.yaml``,
``.psdlc/verify.yaml``) using either the ``abca_testing.unit_tests`` schema or
the ``version: 1 / fast.commands`` schema, plus deterministic polyglot test
command inference for Node/JS/TS, Python, Go, Rust, Java, .NET, and mise
projects when no YAML specifies commands.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

# Precedence order for repo-owned test contracts (ABCA-native first, with Linux case variants).
VERIFY_YAML_CANDIDATES: tuple[str, ...] = (
    ".abca/verify.yaml",
    ".abca/Verify.yaml",
    ".abca/verify.yml",
    ".abca/testing.yaml",
    ".abca/testing.yml",
    ".abca/testing",
    ".aidlc/verify.yaml",
    ".aidlc/Verify.yaml",
    ".aidlc/verify.yml",
    "verify.yaml",
    "Verify.yaml",
    "verify.yml",
    ".psdlc/verify.yaml",
    ".psdlc/Verify.yaml",
)

TESTING_GUIDE_CANDIDATES: tuple[str, ...] = (
    "TESTING.md",
    "testing.md",
    ".abca/TESTING.md",
    ".abca/testing.md",
    ".aidlc/TESTING.md",
    ".aidlc/testing.md",
)

_IGNORED_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        ".venv",
        "venv",
        "__pycache__",
        "dist",
        "build",
        "coverage",
        "cdk.out",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        ".next",
        ".turbo",
        "tests",
        "test",
        "__tests__",
    }
)

_MONOREPO_CONTAINER_DIRS = frozenset({"packages", "services", "apps"})
_NPM_PLACEHOLDER_RE = re.compile(r"no test specified", re.IGNORECASE)
_MISE_TEST_TASK_RE = re.compile(r'^\[tasks\.(?:"test"|test)\b', re.MULTILINE)


@dataclass(frozen=True)
class TestingPlan:
    """Resolved testing configuration for a repository checkout."""

    commands: list[str] = field(default_factory=list)
    source: str = "none"
    testing_guide_path: str = ""
    config_error: str = ""
    has_explicit_yaml: bool = False


def _dedupe_commands(commands: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for raw in commands:
        cleaned = raw.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            ordered.append(cleaned)
    return ordered


def _extract_string_list(value: Any, field_name: str) -> tuple[list[str], str]:
    if value is None:
        return [], ""
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        return [], f"'{field_name}' must be a list of command strings"
    return _dedupe_commands(value), ""


def _parse_verify_yaml_dict(raw: dict[str, Any]) -> tuple[list[str], str]:
    """Extract test command lists from known verify/testing YAML structures."""
    for top_key in ("abca_testing", "testing"):
        if top_key in raw:
            block = raw[top_key]
            if not isinstance(block, dict):
                return [], f"'{top_key}' must be a YAML mapping"
            for list_key in ("unit_tests", "unit_test", "commands", "tests"):
                if list_key in block:
                    return _extract_string_list(block[list_key], f"{top_key}.{list_key}")
            return [], ""

    if "unit_tests" in raw:
        return _extract_string_list(raw["unit_tests"], "unit_tests")
    if "unit_test" in raw:
        return _extract_string_list(raw["unit_test"], "unit_test")

    if "fast" in raw:
        fast = raw["fast"]
        if not isinstance(fast, dict):
            return [], "'fast' must be a YAML mapping"
        return _extract_string_list(fast.get("commands"), "fast.commands")

    return [], ""


def _read_yaml_candidate(repo_dir: str, rel_path: str, trusted_ref: str) -> str | None:
    """Read a verify YAML candidate.

    When ``trusted_ref`` is provided (e.g. ``head_sha_before`` in post-agent
    hooks), read strictly from that git revision so an untrusted PR cannot
    modify or introduce a brand-new ``verify.yaml`` to inject shell commands.
    """
    root = Path(repo_dir)
    if not root.is_dir():
        return None
    if trusted_ref:
        try:
            proc = subprocess.run(
                ["git", "show", f"{trusted_ref}:{rel_path}"],
                cwd=repo_dir,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            return proc.stdout if proc.returncode == 0 else None
        except (OSError, subprocess.SubprocessError):
            return None

    disk_path = root / rel_path
    try:
        if disk_path.is_file():
            return disk_path.read_text(encoding="utf-8")
    except OSError:
        return None
    return None


def find_testing_guide(repo_dir: str) -> str:
    """Return relative path to ``TESTING.md`` / ``testing.md`` if present."""
    root = Path(repo_dir)
    for candidate in TESTING_GUIDE_CANDIDATES:
        if (root / candidate).is_file():
            return candidate
    return ""


def _detect_node_pm(pkg_dir: Path, root: Path) -> str:
    for base in (pkg_dir, root):
        if (base / "yarn.lock").is_file():
            return "yarn"
        if (base / "pnpm-lock.yaml").is_file():
            return "pnpm"
        if (base / "bun.lockb").is_file() or (base / "bun.lock").is_file():
            return "bun"
    return "npm"


def _format_node_test_command(pm: str, rel_dir: str) -> str:
    if not rel_dir or rel_dir == ".":
        return f"{pm} test"
    if pm == "yarn":
        return f"yarn --cwd {rel_dir} test"
    if pm == "pnpm":
        return f"pnpm --dir {rel_dir} test"
    if pm == "bun":
        return f"cd {rel_dir} && bun test"
    return f"npm --prefix {rel_dir} test"


def _read_package_json_test(pkg_dir: Path, root: Path, rel_dir: str) -> tuple[str, bool]:
    """Return ``(test_command, is_workspaces_root)`` for a ``package.json`` dir."""
    pkg_file = pkg_dir / "package.json"
    if not pkg_file.is_file():
        return "", False
    try:
        data = json.loads(pkg_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "", False
    if not isinstance(data, dict):
        return "", False

    is_workspaces = bool(data.get("workspaces"))
    scripts = data.get("scripts")
    if not isinstance(scripts, dict):
        return "", is_workspaces
    test_script = scripts.get("test")
    if not isinstance(test_script, str) or not test_script.strip():
        return "", is_workspaces
    if _NPM_PLACEHOLDER_RE.search(test_script):
        return "", is_workspaces

    pm = _detect_node_pm(pkg_dir, root)
    return _format_node_test_command(pm, rel_dir), is_workspaces


def _has_python_tests(target_dir: Path) -> bool:
    if (target_dir / "tests").is_dir() or (target_dir / "test").is_dir():
        return True
    try:
        for entry in target_dir.iterdir():
            if entry.is_file() and (
                entry.name.startswith("test_") or entry.name.endswith("_test.py")
            ):
                return True
    except OSError:
        return False
    return False


_PYTEST_INDICATOR_FILES = (
    "pyproject.toml",
    "setup.cfg",
    "tox.ini",
    "requirements.txt",
    "requirements-dev.txt",
)


def _mentions_pytest(target_dir: Path) -> bool:
    if (target_dir / "pytest.ini").is_file():
        return True
    for filename in _PYTEST_INDICATOR_FILES:
        candidate = target_dir / filename
        if not candidate.is_file():
            continue
        try:
            text = candidate.read_text(encoding="utf-8", errors="ignore").lower()
        except OSError:
            continue
        if "pytest" in text:
            return True
    return False


_UNITTEST_IMPORT_RE = re.compile(r"^\s*(?:import|from)\s+unittest\b", re.MULTILINE)


def _iter_python_test_files(target_dir: Path) -> list[Path]:
    files: list[Path] = []
    try:
        files.extend(
            entry
            for entry in target_dir.iterdir()
            if entry.is_file()
            and (entry.name.startswith("test_") or entry.name.endswith("_test.py"))
        )
    except OSError:
        return files

    for subname in ("tests", "test"):
        subdir = target_dir / subname
        if not subdir.is_dir():
            continue
        try:
            files.extend(p for p in subdir.rglob("*.py") if p.is_file())
        except OSError:
            continue
    return files


def _uses_unittest_only(target_dir: Path) -> bool:
    """Return True when discovered test files import ``unittest`` without ``pytest``."""
    saw_unittest = False
    for test_file in _iter_python_test_files(target_dir):
        try:
            text = test_file.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if "pytest" in text.lower():
            return False
        if _UNITTEST_IMPORT_RE.search(text):
            saw_unittest = True
    return saw_unittest


def _infer_pytest_command(target_dir: Path, rel_dir: str) -> str:
    """Choose the best available pytest invocation for ``target_dir``."""
    if (target_dir / "uv.lock").is_file():
        return "uv run pytest" if rel_dir == "." else f"uv run --directory {rel_dir} pytest"

    for venv_name in (".venv", "venv"):
        venv_pytest = target_dir / venv_name / "bin" / "pytest"
        if venv_pytest.is_file():
            return (
                f"{rel_dir}/{venv_name}/bin/pytest" if rel_dir != "." else f"{venv_name}/bin/pytest"
            )

    if shutil.which("pytest") is None and shutil.which("uv") is not None:
        req_flags = [
            f"--with-requirements {req_name}"
            for req_name in ("requirements.txt", "requirements-dev.txt")
            if (target_dir / req_name).is_file()
        ]
        prefix = "uv run" if rel_dir == "." else f"uv run --directory {rel_dir}"
        return " ".join([prefix, *req_flags, "--with pytest", "pytest"])

    return "pytest" if rel_dir == "." else f"pytest {rel_dir}"


def _infer_python_command(target_dir: Path, rel_dir: str) -> str:
    has_tests = _has_python_tests(target_dir)
    uses_pytest = _mentions_pytest(target_dir)
    if not has_tests and not uses_pytest:
        return ""

    if (
        not uses_pytest
        and not (target_dir / "pyproject.toml").is_file()
        and _uses_unittest_only(target_dir)
    ):
        if rel_dir == ".":
            return "python -m unittest discover"
        return f"python -m unittest discover -s {rel_dir}"

    return _infer_pytest_command(target_dir, rel_dir)


def _infer_mise_test_command(root: Path) -> str:
    for name in ("mise.toml", ".mise.toml"):
        candidate = root / name
        if not candidate.is_file():
            continue
        try:
            text = candidate.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if _MISE_TEST_TASK_RE.search(text):
            return "mise run test"
    return ""


def _candidate_subdirs(root: Path) -> list[tuple[Path, str]]:
    """Return immediate non-ignored child packages (plus nested workspace packages)."""
    dirs: list[tuple[Path, str]] = []
    try:
        entries = sorted(root.iterdir(), key=lambda p: p.name)
    except OSError:
        return dirs

    for child in entries:
        if not child.is_dir() or child.name.startswith(".") or child.name in _IGNORED_DIRS:
            continue
        dirs.append((child, child.name))
        if child.name in _MONOREPO_CONTAINER_DIRS:
            try:
                nested = sorted(child.iterdir(), key=lambda p: p.name)
            except OSError:
                continue
            dirs.extend(
                (sub, f"{child.name}/{sub.name}")
                for sub in nested
                if sub.is_dir() and not sub.name.startswith(".") and sub.name not in _IGNORED_DIRS
            )
    return dirs


def _prefix_subdir(rel_dir: str, command: str) -> str:
    return command if rel_dir == "." else f"cd {rel_dir} && {command}"


def _has_dotnet_project(target_dir: Path) -> bool:
    try:
        return any(
            entry.is_file() and entry.suffix in (".sln", ".csproj", ".fsproj")
            for entry in target_dir.iterdir()
        )
    except OSError:
        return False


def _infer_extra_ecosystem_commands(target_dir: Path, rel_dir: str) -> list[str]:
    """Infer Rust, Java (Maven/Gradle), and .NET test commands for ``target_dir``."""
    commands: list[str] = []
    if (target_dir / "go.mod").is_file():
        commands.append(_prefix_subdir(rel_dir, "go test ./..."))
    if (target_dir / "Cargo.toml").is_file():
        commands.append(_prefix_subdir(rel_dir, "cargo test"))
    if (target_dir / "pom.xml").is_file():
        maven_bin = "./mvnw" if (target_dir / "mvnw").is_file() else "mvn"
        commands.append(_prefix_subdir(rel_dir, f"{maven_bin} test"))
    if (target_dir / "build.gradle").is_file() or (target_dir / "build.gradle.kts").is_file():
        gradle_bin = "./gradlew" if (target_dir / "gradlew").is_file() else "gradle"
        commands.append(_prefix_subdir(rel_dir, f"{gradle_bin} test"))
    if _has_dotnet_project(target_dir):
        commands.append(_prefix_subdir(rel_dir, "dotnet test"))
    return commands


def infer_test_commands(repo_dir: str) -> list[str]:
    """Deterministically infer unit-test commands across common ecosystems."""
    root = Path(repo_dir)
    if not root.is_dir():
        return []

    commands: list[str] = []
    mise_cmd = _infer_mise_test_command(root)
    if mise_cmd:
        commands.append(mise_cmd)

    root_node_cmd, root_is_workspaces = _read_package_json_test(root, root, ".")
    if root_node_cmd:
        commands.append(root_node_cmd)

    root_py_cmd = _infer_python_command(root, ".")
    if root_py_cmd:
        commands.append(root_py_cmd)

    commands.extend(_infer_extra_ecosystem_commands(root, "."))

    for subdir, rel in _candidate_subdirs(root):
        if not (root_is_workspaces and root_node_cmd):
            node_cmd, _ = _read_package_json_test(subdir, root, rel)
            if node_cmd:
                commands.append(node_cmd)
        py_cmd = _infer_python_command(subdir, rel)
        if py_cmd:
            commands.append(py_cmd)
        commands.extend(_infer_extra_ecosystem_commands(subdir, rel))

    return _dedupe_commands(commands)


def resolve_testing_plan(
    repo_dir: str,
    *,
    trusted_ref: str = "",
    include_inferred: bool = True,
) -> TestingPlan:
    """Resolve repo testing configuration from YAML contracts or auto-inference."""
    guide_path = find_testing_guide(repo_dir)
    for rel_path in VERIFY_YAML_CANDIDATES:
        raw_text = _read_yaml_candidate(repo_dir, rel_path, trusted_ref)
        if raw_text is None:
            continue
        try:
            parsed = yaml.safe_load(raw_text)
        except yaml.YAMLError as exc:
            return TestingPlan(
                source=f"yaml:{rel_path}",
                testing_guide_path=guide_path,
                config_error=f"Invalid YAML in {rel_path}: {exc}",
                has_explicit_yaml=True,
            )
        if parsed is None:
            # Empty verify YAML -> fall through to auto-inference cleanly.
            break
        if not isinstance(parsed, dict):
            return TestingPlan(
                source=f"yaml:{rel_path}",
                testing_guide_path=guide_path,
                config_error=f"{rel_path} must be a YAML mapping",
                has_explicit_yaml=True,
            )
        commands, err = _parse_verify_yaml_dict(parsed)
        if err:
            return TestingPlan(
                source=f"yaml:{rel_path}",
                testing_guide_path=guide_path,
                config_error=f"{rel_path}: {err}",
                has_explicit_yaml=True,
            )
        if commands:
            return TestingPlan(
                commands=commands,
                source=f"yaml:{rel_path}",
                testing_guide_path=guide_path,
                has_explicit_yaml=True,
            )
        # YAML exists with no unit_tests specified -> fall through cleanly to inference.
        break

    if include_inferred:
        inferred = infer_test_commands(repo_dir)
        if inferred:
            return TestingPlan(
                commands=inferred,
                source="inferred",
                testing_guide_path=guide_path,
            )

    default_commands = _load_default_verify_commands()
    if default_commands:
        return TestingPlan(
            commands=default_commands,
            source="default:verify.yaml",
            testing_guide_path=guide_path,
        )

    return TestingPlan(testing_guide_path=guide_path)


DEFAULT_VERIFY_YAML_PATH = Path(__file__).resolve().parent / "defaults" / "verify.yaml"


def _load_default_verify_commands() -> list[str]:
    """Read optional fallback commands from built-in ``defaults/verify.yaml``."""
    try:
        if not DEFAULT_VERIFY_YAML_PATH.is_file():
            return []
        parsed = yaml.safe_load(DEFAULT_VERIFY_YAML_PATH.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return []
    if not isinstance(parsed, dict):
        return []
    commands, err = _parse_verify_yaml_dict(parsed)
    return [] if err else commands
