"""Keep provider choices in adapters, not session logic."""
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
violations = []


def check(path, pattern, *, rust=False):
    source = path.read_text()
    if rust:
        # Only skip the annotated item. Inline fixtures sometimes precede RPCs.
        source = re.sub(
            r"(?ms)^#\[cfg\(test\)\]\n.*?(?:^\}|^mod \w+;)",
            lambda m: "\n" * m[0].count("\n"),
            source,
        )
    for number, line in enumerate(source.splitlines(), 1):
        if re.search(pattern, line.split("//", 1)[0]):
            violations.append(f"{path.relative_to(ROOT)}:{number}: {line.strip()}")


for path in (ROOT / "crates/agentad/src").rglob("*.rs"):
    if "tests" in path.parts or path.name in {"tests.rs", "codex_accounts.rs"}:
        continue
    check(path, r"\bRuntimeKind::", rust=True)
    check(path, r"\.status\s*=\s*SessionStatus::|\bsession\.turn_id\s*=(?!=)", rust=True)

check(ROOT / "crates/agenta-runtime/src/runtime_install.rs",
      r"\bmatch\s+kind\b|(?:==|!=)\s*RuntimeKind::|RuntimeKind::\w+\s*(?:==|!=|=>)", rust=True)

for name in ("manager.rs", "acp/driver.rs"):
    check(ROOT / "crates/agenta-runtime/src" / name, r"\bRuntimeKind::", rust=True)

for path in (ROOT / "app/src").rglob("*.ts*"):
    if path.name != "RuntimeIcon.tsx":
        check(path, r'''\bruntime\s*[!=]==\s*["'](?:codex|antigravity|dsh|claude|fake)["']''')

for crate in ("agentad", "agenta-runtime", "agenta-core"):
    for path in (ROOT / "crates" / crate / "src").rglob("*.rs"):
        check(path, r"\bquestion_protocol\b|\bQuestionProtocol::", rust=True)

for path in (ROOT / "app/src").rglob("*.ts*"):
    if "protocol" not in path.parts and path.name not in {"runtimeCapabilities.ts", "runtimeRegistry.ts"}:
        check(path, r"\bquestionProtocol\b")
    else:
        check(path, r"\bquestionProtocol\s*[!=]=")

if violations:
    print("Use capabilities, a runtime adapter, or a session decision:", *violations, sep="\n")
    sys.exit(1)
