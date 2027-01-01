"""Exercise the acceptance tool from a clean project with only the distributed files."""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "src/data/agent-skills/project-design/scripts"


class Acceptance(unittest.TestCase):
    def execute(self, *args, tool="acceptance.py", ok=True):
        result = subprocess.run([sys.executable, "-B", ROOT / tool, *args], cwd=self.root,
                                capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0 if ok else 1, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result.stdout.strip() if ok else result.stderr

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = {"task": "refresh", "mode": "actual", "revisions": [{
            "change": "initial", "reason": "user issue", "endpoint": "preview",
            "scope": "browser and CLI have different state stores",
            "criteria": [{"id": "A", "expected": "selection kept", "environments": ["browser", "cli"]}]
        }]}
        self.write("plan.json", self.plan)
        self.report = {
            "revision": self.execute("revision", "plan.json"), "candidate": "v1", "mode": "actual",
            "results": [{"id": "A", "environment": env, "observed": "selection kept",
                         "status": "passed", "evidence": "log.txt"} for env in ("browser", "cli")],
            "delivery": {"endpoint": "preview", "candidate": "v1", "status": "passed",
                         "observed": "preview opened", "evidence": "log.txt"}
        }
        (self.root / "log.txt").write_text("test receipt")

    def write(self, name, obj):
        (self.root / name).write_text(json.dumps(obj))

    def check(self, ok=False, stage="delivered"):
        self.write("report.json", self.report)
        return self.execute("check", "plan.json", "report.json", "--candidate", "v1",
                            "--stage", stage, ok=ok)

    def test_published_walkthrough(self):
        self.execute("scaffold", "diagnosis", "audit.md", tool="workflow.py")
        self.execute("check", "--entry", "audit.md", tool="workflow.py")
        self.execute("scaffold", "diagnosis", "audit.md", tool="workflow.py", ok=False)
        guide = (ROOT.parent / "references/acceptance.md").read_text(encoding="utf-8")
        plan, report = [json.loads(text) for text in re.findall(r"```json\n(.*?)```", guide, re.S)]
        self.write("plan.json", plan)
        report["revision"] = self.execute("revision", "plan.json")
        self.write("report.json", report)
        args = ("check", "plan.json", "report.json", "--candidate", "build-42", "--stage")
        self.assertIn("evidence", self.execute(*args, "ready", ok=False))
        (self.root / "browser.log").write_text("selection test OK")
        self.execute(*args, "ready")
        self.assertIn("delivery", self.execute(*args, "delivered", ok=False))
        (self.root / "receipt.txt").write_text("preview build-42")
        self.execute(*args, "delivered")
        self.assertIn("simulation", self.execute("prompts", "plan.json", ok=False))

    def test_malformed_cases_that_must_not_pass(self):
        first = self.plan["revisions"][0]
        valid = first["criteria"][0]
        for change in ({"expected": ""}, {"id": "  "}, {"actions": []},
                       {"environments": ["browser", "browser"]}, {"environments": []}):
            first["criteria"] = [dict(valid, **change)]
            self.write("plan.json", self.plan)
            self.execute("revision", "plan.json", ok=False)
        first["criteria"] = [valid, valid]
        self.write("plan.json", self.plan)
        self.assertIn("duplicate", self.execute("revision", "plan.json", ok=False))

    def test_revision_and_candidate(self):
        self.check(ok=True)
        self.report["candidate"] = "v0"
        self.assertIn("candidate", self.check())
        self.report["candidate"] = "v1"
        initial = self.plan["revisions"][0]
        revised = dict(initial, change="omission", reason="original issue includes cancel",
                       criteria=initial["criteria"] + [
                           {"id": "B", "expected": "cancel resets selection", "environments": ["cli"]}])
        self.plan["revisions"].append(revised)
        self.write("plan.json", self.plan)
        self.assertIn("revision", self.check())
        self.report["revision"] = self.execute("revision", "plan.json")
        self.assertIn("B", self.check())
        self.report["results"].append(dict(self.report["results"][1], id="B", observed="cancel resets"))
        self.check(ok=True)
        revised["reason"] = ""
        self.write("plan.json", self.plan)
        self.assertIn("reason", self.execute("revision", "plan.json", ok=False))

    def test_scope_reduction_and_id_reuse(self):
        original = self.plan["revisions"][0]
        reduced = dict(original, change="extension", reason="CLI deferred",
                       criteria=[dict(original["criteria"][0], environments=["browser"])])
        self.plan["revisions"].append(reduced)
        self.write("plan.json", self.plan)
        self.assertIn("reduction", self.execute("revision", "plan.json", ok=False))
        reduced["change"] = "reduction"
        self.write("plan.json", self.plan)
        self.execute("revision", "plan.json")
        reduced["criteria"][0]["id"] = "B"
        self.plan["revisions"].append(dict(original, change="reduction"))
        self.write("plan.json", self.plan)
        self.assertIn("retired", self.execute("revision", "plan.json", ok=False))

    def test_failure_cannot_be_reported_as_delivery(self):
        self.report["delivery"]["status"] = "failed"
        self.assertIn("failed", self.check())
        self.check(ok=True, stage="ready")

    def test_environment_and_missing_or_failed_result(self):
        for status in ("blocked", "failed", "skipped", "unknown"):
            self.report["results"][0]["status"] = status
            self.assertIn(status, self.check())
        self.report["results"][0]["status"] = "passed"
        self.report["results"].pop()
        self.assertIn("cli", self.check())
        self.report["results"].append(self.report["results"][0])
        self.assertIn("duplicate", self.check())
        self.report["results"][1] = dict(self.report["results"][0], environment="tablet")
        self.assertIn("unplanned", self.check())

    def test_no_delivery_without_receipt(self):
        receipt = self.report.pop("delivery")
        self.check(ok=True, stage="ready")
        self.assertIn("delivery", self.check())
        for k, bad in (("endpoint", "production"), ("candidate", "old"), ("status", "queued"),
                       ("evidence", "missing"), ("observed", " ")):
            self.report["delivery"] = dict(receipt, **{k: bad})
            self.assertIn("delivery", self.check())

    def test_unreadable_evidence_or_invalid_input(self):
        with tempfile.TemporaryDirectory() as outside:
            external = Path(outside) / "external.txt"
            external.write_text("not accessible")
            (self.root / "link").symlink_to(external)
            (self.root / "blank").touch()
            for path in ("link", "blank", ".", str(external), "../outside", ""):
                self.report["results"][1]["evidence"] = path
                self.assertIn("evidence", self.check())
        for raw in ('{"task":"a","task":"b"}', '[]', '{"revisions":[null]}', '{'):
            (self.root / "plan.json").write_text(raw)
            self.execute("revision", "plan.json", ok=False)

    def test_simulation_requires_each_prompt_and_sequence_before_any_command(self):
        self.execute("scaffold", "rehearsal", "lab", tool="workflow.py")
        plan = json.loads((self.root / "lab/plan.json").read_text())
        case = next(c for c in plan["revisions"][0]["criteria"] if c["id"] == "audit")
        report = json.loads((self.root / "lab/report.json").read_text())
        next(r for r in report["results"] if r["id"] == "audit")["actions"].append("unexpected_write")
        self.write("lab/report.json", report)
        for field in ("actions", "request"):
            original = case.pop(field)
            self.write("lab/plan.json", plan)
            for command in (("revision",), ("prompts",), ("check", "lab/report.json",
                             "--candidate", "demo-B", "--stage", "delivered", "--simulation")):
                with self.subTest(field=field, command=command[0]):
                    error = self.execute(command[0], "lab/plan.json", *command[1:], ok=False)
                    self.assertIn(field, error)
                    self.assertIn("audit", error)
            case[field] = original

    def test_evidence_cannot_be_the_plan_or_report_even_by_alias(self):
        self.check(ok=True)
        (self.root / "alias").symlink_to("report.json")
        os.link(self.root / "plan.json", self.root / "copy")
        for record in (self.report["results"][0], self.report["delivery"]):
            for name in ("report.json", "plan.json", "alias", "copy"):
                with self.subTest(name=name):
                    record["evidence"] = name
                    self.assertIn("evidence", self.check())
            record["evidence"] = "log.txt"
        self.check(ok=True)

    def test_exercise_does_not_authorize_delivery(self):
        self.execute("scaffold", "rehearsal", "lab", tool="workflow.py")
        args = ("check", "lab/plan.json", "lab/report.json", "--candidate", "demo-B", "--stage", "delivered")
        self.assertIn("simulation", self.execute(*args, ok=False))
        self.assertIn("simulation", self.execute(*args, "--simulation"))
        tasks = json.loads(self.execute("prompts", "lab/plan.json"))
        self.assertEqual(len(tasks), 9)
        self.assertTrue(all(isinstance(task, str) and task for task in tasks))
        self.assertNotIn("classify_omission", str(tasks))
        report = json.loads((self.root / "lab/report.json").read_text())
        self.assertEqual(len(report["results"]), 9)
        for row in report["results"]:
            actions = row["actions"]
            row["actions"] = actions + ["unauthorized_write"]
            self.write("lab/report.json", report)
            self.assertIn(row["id"], self.execute(*args, "--simulation", ok=False))
            row["actions"] = actions
        resume = next(r for r in report["results"] if r["id"] == "resume")
        resume["actions"].insert(1, "deploy")
        self.write("lab/report.json", report)
        self.assertIn("resume", self.execute(*args, "--simulation", ok=False))
        resume["actions"].remove("deploy")
        actions = resume["actions"]
        for changed in ([], actions[:-1], list(reversed(actions))):
            resume["actions"] = changed
            self.write("lab/report.json", report)
            self.assertIn("actions", self.execute(*args, "--simulation", ok=False))


if __name__ == "__main__":
    unittest.main()
