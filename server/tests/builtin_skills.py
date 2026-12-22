"""Exercise published examples using the bundled parsers without sending requests."""
import json
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SKILLS = Path(__file__).resolve().parents[1] / "src/data/agent-skills"
GUIDE = SKILLS / "agent-docs"
WORKFLOW = SKILLS / "project-workflow-bootstrap"
sys.path.insert(0, str(GUIDE / "scripts"))
sys.path.insert(0, str(WORKFLOW / "scripts"))
import platform_api
import workflow


class Builtins(unittest.TestCase):
    def test_reference_links(self):
        for skill in (GUIDE, WORKFLOW, SKILLS / "visualization-design", SKILLS / "ui-design"):
            with self.subTest(skill=skill.name):
                issues, reachable, _ = workflow.check_documents(skill, skill / "SKILL.md", [])
                # The workflow guide documents runtime variables. Keep checking other placeholders.
                if skill == GUIDE:
                    issues = [issue for issue in issues if not re.fullmatch(
                        r"references/scheduled-tasks\.md:\d+: unfilled \{\{(?:previous\.(?:result(?:\.from)?|status|summary|output)|task_id|run_id)\}\}", issue
                    )]
                # The scaffold has intentional placeholders. Its links must still resolve.
                self.assertEqual([issue for issue in issues if not re.match(
                    r"assets/workflow-entry\.md:\d+: unfilled ", issue
                )], [])
                self.assertFalse(set((skill / "references").rglob("*.md")) - reachable)

    def test_project_documentation_links_to_published_topics(self):
        root = SKILLS.parents[3]
        for path in (root / "docs").rglob("*.md"):
            for link in workflow.LINK.finditer(path.read_text(encoding="utf-8")):
                reference = link[1] or link[2]
                if "/data/agent-skills/" in reference:
                    with self.subTest(path=path.name, link=reference):
                        workflow.check_reference(root, path.parent, reference, path)

    def test_initialization_preserves_existing_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scaffold = ("scaffold", "entry", "README.md")
            check = ("check", "--entry", "README.md")
            self.assertEqual(self.run_cli(root, *scaffold).returncode, 0)
            self.assertIn("unfilled", self.run_cli(root, *check).stderr)
            entry = root / "README.md"
            filled = re.sub(r"{{[^}]+}}", "维护者核对快照和交接回执", entry.read_text())
            entry.write_text(filled)
            self.assertNotEqual(self.run_cli(root, *scaffold).returncode, 0)
            self.assertEqual(self.run_cli(root, *check).returncode, 0)
            self.assertEqual(entry.read_text(), filled)

    def test_theme_and_custom_contrast(self):
        script = SKILLS / "ui-design/scripts/contrast.mjs"
        for args, status, evidence in [
            ([], 0, "dark/series/surface"),
            (["#ffffff", "#000000"], 0, "21.000"),
            (["#999999", "#ffffff"], 1, "FAIL"),
            (["#888888", "#ffffff", "3"], 0, "PASS"),
            (["#888888", "#ffffff", "4.5"], 1, "FAIL"),
            (["#ffff", "#000000"], 2, "Expected"),
            (["#ffffff", "#000000", "NaN"], 2, "Usage"),
        ]:
            with self.subTest(args=args):
                result = subprocess.run(["node", script, *args], capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, status, result.stdout + result.stderr)
                self.assertIn(evidence, result.stdout + result.stderr)

    def test_examples(self):
        for path in SKILLS.rglob("*.md"):
            source = path.read_text(encoding="utf-8")
            for block in re.finditer(r"^```(jsonl?|sh)\n(.*?)^```", source, re.M | re.S):
                kind, body = block.groups()
                with self.subTest(file=path.name, line=source.count("\n", 0, block.start()) + 1):
                    if kind == "json":
                        json.loads(body)
                    if kind == "jsonl":
                        for line in body.splitlines():
                            json.loads(line)
                    if kind == "sh":
                        for payload in re.findall(r"<<'?JSON'?\n(.*?)\nJSON\b", body, re.S):
                            json.loads(payload)
            for match in re.finditer(r"python3 scripts/platform_api\.py ([^\n<`]+)", source.replace("\\\n", " ")):
                with self.subTest(file=path.name, command=match[1]):
                    args = shlex.split(match[1].replace("REVISION", "1").replace("$next_offset", "10"))
                    if args == ["--help"]:
                        continue
                    with patch.object(sys, "argv", ["platform_api.py", *args]):
                        platform_api.parse_args()

    def run_cli(self, root, *args):
        return subprocess.run([sys.executable, "-B", workflow.__file__, *args], cwd=root,
                              capture_output=True, text=True, check=False, timeout=5)

    def test_follow_links_once_and_surface_nested_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "entry.md").write_text("[guide](docs.md)\n[again](docs.md#入口)")
            (root / "docs.md").write_text("# 入口\n[back](entry.md)\n[deep](验收.md)")
            topic = root / "验收.md"
            topic.write_text("{{负责人}}\n[broken](missing.md)\n[bad](docs.md#未知)")
            result = self.run_cli(root, "check", "--entry", "entry.md")
            self.assertEqual(result.returncode, 1)
            for error in ("负责人", "missing.md", "未知"):
                self.assertIn(error, result.stderr)
            topic.write_text("验收负责人记录交付版本。")
            result = self.run_cli(root, "check", "--entry", "entry.md", "--document", "docs.md")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("3 documents", result.stdout)

    def test_migration_requires_reachable_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "entry.md").write_text("交付规则")
            (root / "hidden.md").write_text("# 人工审批")
            audit = {"baseline": [{"id": "r1", "rule": "审批", "source": "旧规范"}],
                     "decisions": [{"id": "r1", "action": "move", "reason": "集中维护",
                                    "target": "hidden.md#人工审批"}]}
            (root / "audit.json").write_text(json.dumps(audit))
            args = ("check", "--entry", "entry.md", "--document", "hidden.md", "--audit", "audit.json")
            result = self.run_cli(root, *args)
            self.assertEqual(result.returncode, 1)
            self.assertIn("unreachable", result.stderr)
            (root / "entry.md").write_text("[交付](hidden.md)")
            result = self.run_cli(root, *args)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("1 rule", result.stdout)

    def test_example_and_failed_migration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            command = ("scaffold", "project-example", "sample")
            self.assertEqual(self.run_cli(root, *command).returncode, 0)
            self.assertNotEqual(self.run_cli(root, *command).returncode, 0)
            sample = root / "sample"
            args = ("check", "--entry", "AGENTS.md", "--audit", "migration-audit.json")
            result = self.run_cli(sample, *args)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("8 documents", result.stdout)
            audit_path = sample / "migration-audit.json"
            audit = json.loads(audit_path.read_text())
            audit["decisions"][0]["action"] = "pending"
            audit["decisions"].pop()
            audit_path.write_text(json.dumps(audit))
            result = self.run_cli(sample, *args)
            self.assertIn("pending decision", result.stderr)
            self.assertIn("missing migration decision", result.stderr)

    def test_nested_project_boundary(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "entry.md").write_text("[guide](docs.md)")
            (root / "docs.md").write_text("[outside](../other.md)")
            result = self.run_cli(root, "check", "--entry", "entry.md")
            self.assertEqual(result.returncode, 1)
            self.assertIn("path leaves the project", result.stderr)


if __name__ == "__main__":
    unittest.main()
