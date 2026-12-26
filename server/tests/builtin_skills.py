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
WORKFLOW = SKILLS / "project-design"
sys.path.insert(0, str(GUIDE / "scripts"))
sys.path.insert(0, str(WORKFLOW / "scripts"))
import platform_api
import workflow


class Builtins(unittest.TestCase):
    def test_reference_links(self):
        for skill in (GUIDE, WORKFLOW, SKILLS / "ui-design"):
            with self.subTest(skill=skill.name):
                variables = {"previous.status", "previous.result", "previous.result.from",
                             "previous.summary", "previous.output", "task_id", "run_id"} if skill == GUIDE else set()
                issues, reachable, _ = workflow.check_documents(skill, skill / "SKILL.md", [], variables)
                # The scaffold has intentional placeholders. Its links must still resolve.
                self.assertEqual([issue for issue in issues if not re.match(
                    r"assets/workflow-entry\.md:\d+: unfilled ", issue
                )], [])
                self.assertFalse(set((skill / "references").rglob("*.md")) - reachable)

    def test_project_documentation_links_to_published_topics(self):
        root = SKILLS.parents[3]
        for path in (root / "docs").rglob("*.md"):
            for reference in workflow.link_targets(path.read_text(encoding="utf-8")):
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

    def test_running_projects_and_batch_guide(self):
        cli = (GUIDE / "references/cli.md").read_text()
        mcp = (GUIDE / "references/mcp.md").read_text()
        with self.subTest("live project status"):
            self.assertIn("running-projects", cli)
            with patch.object(sys, "argv", ["platform_api.py", "running-projects", "--project-id=p", "--cursor=42"]):
                self.assertEqual(platform_api.make_request(platform_api.parse_args()),
                                 ("/tabs", "view=running&project_id=p&cursor=42", None))
        with self.subTest("deferred tools"):
            self.assertNotIn("反馈和归档同样可用", mcp)
            self.assertIn("feedback", mcp)
        with self.subTest("mixed batch"):
            examples = [json.loads(s) for s in re.findall(r"^```json\n(.*?)^```", mcp, re.M | re.S)]
            batches = [v["calls"] for v in examples if v.get("action") == "batch"]
            pair = next((calls for calls in batches if {c["tool"] for c in calls} == {"projects", "scheduled_tasks"}), None)
            self.assertIsNotNone(pair)
            actions = {c["tool"]: c["arguments"]["action"] for c in pair}
            self.assertEqual(actions, {"projects": "running", "scheduled_tasks": "list"})

    def test_discover_and_project_selectors(self):
        with patch.object(sys, "argv", ["platform_api.py", "discover-api", "scheduled_task", "pause"]):
            self.assertEqual(platform_api.make_request(platform_api.parse_args()),
                             ("/apis", "resource=scheduled_task&operation=pause", None))
        source = (GUIDE / "references/knowledge-use.md").read_text()
        for command in ("find-knowledge", "read-knowledge"):
            line = next(line for line in source.splitlines() if f".py {command} " in line and "--project-id" in line)
            args = shlex.split(line.replace("$project_id", "-abcde1234567").replace("$item_id", "sample"))
            with patch.object(sys, "argv", args[1:]):
                self.assertIn("project_id=-abcde1234567", platform_api.make_request(platform_api.parse_args())[1])

    def test_schedule_example_ids(self):
        guide = (GUIDE / "references/scheduled-tasks.md").read_text()
        runs = (GUIDE / "references/run-results.md").read_text()
        value = "-abcde1234567"
        for source, command, expected in [
            (runs, 'scheduled-task-runs --view summary --limit 5 -- "$task_id"', "view=summary&limit=5"),
            (runs, 'scheduled-task-runs --before="$cursor" --view summary --limit 5 -- "$task_id"',
             f"before={value}&view=summary&limit=5"),
            (guide, 'scheduled-task-runs --run-id="$run_id" -- "$task_id"', f"run_id={value}"),
        ]:
            with self.subTest(command=command):
                self.assertIn(command, source)
                args = shlex.split(re.sub(r"[$][a-z_]+", value, command))
                with patch.object(sys, "argv", ["platform_api.py", *args]):
                    self.assertEqual(platform_api.make_request(platform_api.parse_args()),
                                     (f"/scheduled-tasks/{value}/runs", expected, None))
        for command, hint in [("scheduled-task-runs", "--run-id="), ("call-api", "view=full")]:
            help_text = subprocess.check_output([sys.executable, "-B", platform_api.__file__, command, "--help"], text=True)
            self.assertIn(hint, help_text)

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

    def test_parentheses_and_literal_examples(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            entry = root / "entry.md"
            for url in ("plan(v2).md", r"plan\(v2\).md", "plan(v(2)).md"):
                with self.subTest(url=url):
                    entry.write_text(f'[验收]({url}#目标 "标题")')
                    self.assertIn("target does not exist", self.run_cli(root, "check", "--entry", "entry.md").stderr)
                    target = root / url.replace("\\", "")
                    target.write_text("# 目标")
                    self.assertEqual(self.run_cli(root, "check", "--entry", "entry.md").returncode, 0)
                    target.unlink()
            entry.write_text("`{{ args }}`\n~~~yaml\nname: {{ service.name }}\n[example](absent.md)\n~~~")
            args = ("check", "--entry", "entry.md", "--literal", "args", "--literal", "service.name")
            result = self.run_cli(root, *args)
            self.assertEqual(result.returncode, 0, result.stderr)
            entry.write_text("`{{ args }}` {{负责人}}\n~~~\n{{交付终点}}\n~~~")
            result = self.run_cli(root, *args)
            self.assertIn("负责人", result.stderr)
            self.assertIn("交付终点", result.stderr)

    def test_duplicate_migration_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "entry.md").write_text("发布规则")
            for first, last in (("pending", "keep"), ("keep", "pending")):
                with self.subTest(first=first):
                    (root / "audit.json").write_text(
                        '{"baseline":[{"id":"R","rule":"发布","source":"v1"}],'
                        '"decisions":[{"id":"R","action":"%s","action":"%s","reason":"r","target":"entry.md"}]}'
                        % (first, last))
                    result = self.run_cli(root, "check", "--entry", "entry.md", "--audit", "audit.json")
                    self.assertIn("duplicate JSON key: action", result.stderr)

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
