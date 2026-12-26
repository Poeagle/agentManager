#!/usr/bin/env python3
"""Check a project's versioned acceptance plan and local evidence, without performing delivery."""

import argparse
import hashlib
import json
import sys
from pathlib import Path


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def load(path):
    if not path.is_file() or path.stat().st_size > 4 * 1024 * 1024:
        raise ValueError(f"expected a JSON file of at most 4 MiB: {path}")
    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected an object")
    return data


def require(row, *keys):
    for key in keys:
        if not isinstance(row, dict) or not isinstance(row.get(key), str) or not row[key].strip():
            raise ValueError(f"missing or invalid {key}")


def rows(row, key):
    value = row.get(key)
    if not isinstance(value, list) or not value:
        raise ValueError(f"expected a nonempty list for {key}")
    return value


def labels(row, key):
    values = rows(row, key)
    if any(not isinstance(v, str) or not v.strip() or v != v.strip() for v in values):
        raise ValueError(f"invalid {key}")
    return values


def validate_plan(plan):
    require(plan, "task")
    if plan.get("mode") not in ("actual", "simulation"):
        raise ValueError("expected plan mode actual or simulation")
    previous_pairs = set()
    previous = set()
    retired = set()
    for number, snapshot in enumerate(rows(plan, "revisions"), 1):
        require(snapshot, "change", "reason", "endpoint", "scope")
        changes = {"initial"} if number == 1 else {"omission", "extension", "correction", "reduction"}
        if snapshot["change"] not in changes:
            raise ValueError(f"revision {number}: expected change from {sorted(changes)}")
        criteria = {}
        current = set()
        for item in rows(snapshot, "criteria"):
            require(item, "id", "expected")
            key = item["id"]
            if key.strip() != key or key in current or key in retired:
                raise ValueError(f"invalid, duplicate or retired id: {key}")
            current.add(key)
            try:
                if plan["mode"] == "simulation":
                    require(item, "request")
                    actions = labels(item, "actions")
                else:
                    actions = labels(item, "actions") if "actions" in item else None
            except ValueError as error:
                raise ValueError(f"revision {number}, {key}: {error}") from error
            for env in labels(item, "environments"):
                if (key, env) in criteria:
                    raise ValueError(f"duplicate environment: {key}/{env}")
                criteria[key, env] = actions
        if previous_pairs - criteria.keys() and snapshot["change"] != "reduction":
            raise ValueError("removing criteria or environments requires an explicit reduction")
        retired.update(previous - current)
        previous_pairs = set(criteria)
        previous = current
    canonical = json.dumps(plan, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(canonical.encode()).hexdigest(), snapshot["endpoint"], criteria


def receipt_errors(root, label, record, inputs):
    if not isinstance(record, dict):
        return [f"{label}: missing record"]
    errors = []
    if record.get("status") != "passed":
        errors.append(f"{label}: {record.get('status', 'missing status')}")
    try:
        require(record, "observed", "evidence")
        relative = Path(record["evidence"])
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("expected a relative evidence path")
        target = (root / relative).resolve(strict=True)
        if not target.is_relative_to(root) or not target.is_file():
            raise ValueError("expected a local evidence file under the report directory")
        if any(target.samefile(path) for path in inputs):
            raise ValueError("evidence must be independent of the plan and report")
        with target.open("rb") as source:
            if not source.read(1):
                raise ValueError("empty evidence")
    except (ValueError, OSError, RuntimeError) as error:
        errors.append(f"{label}: observation/evidence: {error}")
    return errors


def check_report(args, plan_mode, revision, endpoint, criteria):
    report = load(args.report)
    mode = "simulation" if args.simulation else "actual"
    if plan_mode != mode:
        raise ValueError(f"expected {mode} plan, got {plan_mode}. Use --simulation only for rehearsal.")
    if report.get("mode") != mode:
        raise ValueError(f"expected mode {mode}, got {report.get('mode')}. Use --simulation only for rehearsal.")
    if report.get("revision") != revision:
        raise ValueError("stale or missing plan revision")
    if not args.candidate.strip() or report.get("candidate") != args.candidate:
        raise ValueError("wrong or missing candidate")

    errors = []
    root = args.report.resolve(strict=True).parent
    inputs = (args.plan, args.report)
    seen = set()
    for row in rows(report, "results"):
        require(row, "id", "environment")
        key = row["id"], row["environment"]
        label = "/".join(key)
        if key in seen:
            errors.append(f"{label}: duplicate result")
        elif key not in criteria:
            errors.append(f"{label}: unplanned result")
        else:
            errors.extend(receipt_errors(root, label, row, inputs))
            if criteria[key] is not None and row.get("actions") != criteria[key]:
                errors.append(f"{label}: observed actions differ from planned sequence")
        seen.add(key)
    for key in sorted(criteria.keys() - seen):
        errors.append(f"{'/'.join(key)}: missing result")

    if args.stage == "delivered":
        delivery = report.get("delivery")
        errors.extend(receipt_errors(root, "delivery", delivery, inputs))
        if isinstance(delivery, dict):
            if delivery.get("endpoint") != endpoint or delivery.get("candidate") != args.candidate:
                errors.append("delivery: wrong endpoint or candidate")
    if errors:
        raise ValueError("\n".join(errors))
    print(f"{mode}: {len(criteria)} checks matched for {args.candidate} ({args.stage}, {endpoint}).")
    print("Checked records and file readability. Review the evidence contents separately.")
    if args.simulation:
        print("Rehearsal only. No delivery authorized or verified.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    revision = commands.add_parser("revision", help="validate plan and print its content identifier")
    revision.add_argument("plan", type=Path)
    prompts = commands.add_parser("prompts", help="print rehearsal requests without expectations or results")
    prompts.add_argument("plan", type=Path)
    check = commands.add_parser("check", help="compare the current plan and candidate to recorded observations")
    check.add_argument("plan", type=Path)
    check.add_argument("report", type=Path)
    check.add_argument("--candidate", required=True, help="independently determined current candidate")
    check.add_argument("--stage", required=True, choices=("ready", "delivered"))
    check.add_argument("--simulation", action="store_true", help="only accept a simulated report")
    args = parser.parse_args()
    try:
        plan = load(args.plan)
        validated = validate_plan(plan)
        if args.command == "revision":
            print(validated[0])
        elif args.command == "prompts":
            if plan["mode"] != "simulation":
                raise ValueError("only simulation plans can export prompts")
            requests = [item["request"] for item in plan["revisions"][-1]["criteria"]]
            print(json.dumps(requests, ensure_ascii=False, indent=2))
        else:
            check_report(args, plan["mode"], *validated)
        return 0
    except (ValueError, RuntimeError, OSError) as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
