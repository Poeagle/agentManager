#!/usr/bin/env python3
"""Scaffold or check a project workflow document and optional migration audit."""

import argparse
import json
import re
import shutil
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

SKILL_ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = {
    "entry": SKILL_ROOT / "assets" / "workflow-entry.md",
    "audit": SKILL_ROOT / "assets" / "migration-audit.json",
    "rehearsal": SKILL_ROOT / "assets" / "rehearsal",
    "diagnosis": SKILL_ROOT / "assets" / "diagnosis.md",
    "project-example": SKILL_ROOT / "references" / "project-example",
}
MARKDOWN_SUFFIXES = {".md", ".markdown"}
ACTIONS = {"keep", "move", "replace", "pending"}
PLACEHOLDER = re.compile(r"\{\{[^{}\n]+\}\}")
LINK = re.compile(r"\[[^\]\n]+\]\(\s*(?:<([^>\n]+)>|([^\s()]+))(?:\s+['\"][^)\n]*['\"])?\s*\)")
INLINE_CODE = re.compile(r"(\x60+)[^\n]*?\1(?!\x60)")
FENCE = re.compile(r"^\s*(\x60{3,}|~{3,})")
HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$")
HTML_ID = re.compile(r"""\b(?:id|name)\s*=\s*["']([^"']+)["']""")


def markdown_lines(text):
    fence = None
    for line in text.splitlines():
        match = FENCE.match(line)
        if match:
            delimiter = match.group(1)
            if fence is None:
                fence = delimiter
            elif delimiter.startswith(fence):
                fence = None
        elif fence is None:
            yield line


def markdown_anchors(path):
    anchors = set()
    for line in markdown_lines(path.read_text(encoding="utf-8")):
        anchors.update(HTML_ID.findall(line))
        heading = HEADING.match(line)
        if heading:
            slug = re.sub(r"[^\w -]", "", heading.group(1).lower()).replace(" ", "-")
            anchor = slug
            suffix = 1
            while anchor in anchors:
                anchor = f"{slug}-{suffix}"
                suffix += 1
            anchors.add(anchor)
    return anchors


def project_path(root, base, raw_path):
    relative = Path(unquote(raw_path))
    if relative.is_absolute():
        raise ValueError("use a project-relative path")
    target = (base / relative).resolve()
    if not target.is_relative_to(root):
        raise ValueError("path leaves the project")
    return target


def check_reference(root, base, reference, document=None):
    parts = urlsplit(reference)
    if parts.scheme or parts.netloc:
        if document is not None:
            return
        raise ValueError("migration target must be a project-relative file")
    if not parts.path and document is None:
        raise ValueError("migration target must include a file path")
    target = project_path(root, base, parts.path) if parts.path else document
    if not target.exists():
        raise ValueError("target does not exist")
    if parts.fragment and target.suffix.lower() in MARKDOWN_SUFFIXES:
        if unquote(parts.fragment) not in markdown_anchors(target):
            raise ValueError("Markdown heading or anchor does not exist")
    if document is None and not target.is_file():
        raise ValueError("migration target must be a file")
    return target


def check_document(root, path, links):
    issues = []
    if not path.is_file():
        return [f"{path.relative_to(root)}: expected a regular file"]
    text = path.read_text(encoding="utf-8")
    for line_number, line in enumerate(text.splitlines(), 1):
        for placeholder in PLACEHOLDER.findall(line):
            issues.append(f"{path.relative_to(root)}:{line_number}: unfilled {placeholder}")
    for line in markdown_lines(text):
        for match in LINK.finditer(INLINE_CODE.sub(" ", line)):
            reference = match.group(1) or match.group(2)
            try:
                target = check_reference(root, path.parent, reference, path)
                if target is not None:
                    links.add(target)
            except (OSError, ValueError) as error:
                issues.append(f"{path.relative_to(root)}: {reference}: {error}")
    return issues


def check_documents(root, entry, additional):
    checked = set()
    issues = []

    def walk(start):
        pending = [start]
        reachable = {start}
        while pending:
            path = pending.pop()
            if path in checked:
                continue
            checked.add(path)
            links = set()
            try:
                issues.extend(check_document(root, path, links))
            except (OSError, UnicodeError) as error:
                issues.append(f"{path.relative_to(root)}: {error}")
                continue
            for target in sorted(links - reachable):
                reachable.add(target)
                if target.suffix.lower() in MARKDOWN_SUFFIXES and target.is_file():
                    pending.append(target)
        return reachable

    # Extra documents extend validation, never the set of rules discoverable from the entry.
    reachable = walk(entry)
    for path in additional:
        walk(path)
    return issues, reachable, checked


def keyed_rows(data, key, required, issues):
    rows = data.get(key)
    if not isinstance(rows, list) or not rows:
        issues.append(f"{key} must be a nonempty array")
        return {}
    indexed = {}
    for number, row in enumerate(rows, 1):
        if not isinstance(row, dict) or any(
            not isinstance(row.get(field), str) or not row[field].strip()
            for field in ("id", *required)
        ):
            issues.append(f"{key}[{number}] needs nonempty {', '.join(('id', *required))}")
            continue
        rule_id = row["id"]
        if rule_id in indexed:
            issues.append(f"{key}: duplicate rule ID {rule_id}")
            continue
        indexed[rule_id] = row
    return indexed


def check_audit(root, path, reachable):
    raw = path.read_text(encoding="utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict):
        return ["migration audit must be a JSON object"], 0
    issues = [f"migration audit: unfilled {value}" for value in PLACEHOLDER.findall(raw)]
    baseline = keyed_rows(data, "baseline", ("source", "rule"), issues)
    decisions = keyed_rows(data, "decisions", ("action", "reason"), issues)
    issues.extend(f"{rule}: missing migration decision" for rule in sorted(baseline.keys() - decisions.keys()))
    issues.extend(f"{rule}: decision has no baseline rule" for rule in sorted(decisions.keys() - baseline.keys()))
    for rule, decision in decisions.items():
        action = decision["action"]
        if action not in ACTIONS:
            issues.append(f"{rule}: unknown action {action}")
        elif action == "pending":
            issues.append(f"{rule}: pending decision; review and resolve before completion")
        else:
            target = decision.get("target")
            if not isinstance(target, str) or not target.strip():
                issues.append(f"{rule}: missing migration target")
                continue
            try:
                if check_reference(root, root, target) not in reachable:
                    issues.append(f"{rule}: {target}: unreachable from entry")
            except (OSError, ValueError) as error:
                issues.append(f"{rule}: {target}: {error}")
    return issues, len(baseline)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    scaffold = commands.add_parser("scaffold", help="copy a template or complete sample into a new path")
    scaffold.add_argument("template", choices=sorted(TEMPLATES))
    scaffold.add_argument("output", type=Path)
    check = commands.add_parser("check", help="check links, placeholders and recorded migration coverage")
    check.add_argument("--root", type=Path, default=Path.cwd())
    check.add_argument("--entry", required=True, help="follow project Markdown links from this entry")
    check.add_argument("--document", action="append", default=[], help="also check an extra document and its links")
    check.add_argument("--audit", help="project-relative JSON migration audit")

    args = parser.parse_args()
    try:
        if args.command == "scaffold":
            template = TEMPLATES[args.template]
            if template.is_dir():
                shutil.copytree(template, args.output)
            else:
                with template.open("rb") as source, args.output.open("xb") as target:
                    shutil.copyfileobj(source, target)
            print(f"Created {args.output}")
            return 0
        root = args.root.resolve(strict=True)
        entry = project_path(root, root, args.entry)
        extra = [project_path(root, root, name) for name in args.document]
        issues, reachable, checked = check_documents(root, entry, extra)
        summary = f"{len(checked)} documents checked ({len(checked & reachable)} from entry)"
        if args.audit:
            audit_issues, rules = check_audit(root, project_path(root, root, args.audit), reachable)
            issues.extend(audit_issues)
            summary += f", {rules} rules in migration audit"
        print(f"{summary}, {len(issues)} issues.")
        for path in sorted(checked):
            print(f"  {path.relative_to(root)}")
        if issues:
            print("\n".join(issues), file=sys.stderr)
            return 1
        print("Workflow files passed structural checks.")
        return 0
    except (OSError, RuntimeError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
