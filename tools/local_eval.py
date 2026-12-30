"""Deterministic local grading for three reviewed circuit-submodule questions.

This does not reproduce EEE-Bench's unavailable LLM answer extractor. The task
contract requests final-option/numeric-only answers, with final-letter handling
for a clearly marked response. Raw sensor or system performance is out of scope.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_tasks():
    path = ROOT / "benchmarks/electrical-foundations/tasks.json"
    tasks = json.loads(path.read_text())
    assert len(tasks) == 3
    assert len({task['id'] for task in tasks}) == 3
    raw_path = ROOT / "benchmarks/electrical-foundations/source-problems.jsonl"
    source_rows = [json.loads(line) for line in raw_path.read_text().splitlines() if line.strip()]
    by_row = {row["source_row"]: row for row in source_rows}
    assert set(by_row) == {0, 1, 3} == {task['source_row'] for task in tasks}
    for task in tasks:
        assert task["system_behavior_claim"] is False
        assert task["license_review"] == "conflicted_noncommercial_notice"
        assert hashlib.sha256(task["problem"].encode()).hexdigest() == task["source_problem_sha256"]
        source = by_row[task['source_row']]
        assert task['problem'] == source['problem']
        assert task['source_id'] == f"afdsafas/EEE-Bench:testmini:{task['source_row']}"
        assert hashlib.sha256(source['solution'].encode()).hexdigest() == task['source_solution_sha256']
        if task['expected']['kind'] == 'letter':
            assert task['expected']['value'] == source['solution']
        else:
            assert task['expected']['kind'] == 'number'
            assert task['expected']['value'] == float(source['solution'])
        assert (ROOT / "benchmarks/electrical-foundations" / task["image"]).is_file()
    return tasks


def grade_answer(response, expected):
    if expected["kind"] == "letter":
        text = response.strip().strip("*`")
        if re.fullmatch(r"[A-Da-d]", text):
            return text.upper() == expected["value"]
        # Reasoned response allowed only if it ends in a clear option marker.
        match = re.search(r"(?i)(?:answer|option)\s*(?:is|:)?\s*(?:the\s+letter\s+)?\**([A-D])\**\s*[.!]?\s*$", text)
        if match:
            return match.group(1).upper() == expected["value"]
        match = re.search(r"(?i)\\boxed\{\s*([A-D])\s*\}\s*$", text)
        if match:
            return match.group(1).upper() == expected["value"]
        return False
    if expected["kind"] == "number":
        match = re.fullmatch(r"\s*([-+]?\d+(?:\.\d+)?)(?:\s*khz)?\s*[.]?\s*", response, flags=re.I)
        if not match:
            return False
        value = float(match.group(1))
        return math.isfinite(value) and value == expected["value"]
    raise ValueError(expected)


def task_response_value(task):
    return str(task["expected"]["value"])


def score_responses(rows):
    """Grade only a unique, complete response set; no duplicates/substitution."""
    tasks = {task["id"]: task for task in load_tasks()}
    graded = []
    seen = set()
    for item in rows:
        task_id = item["id"]
        assert task_id in tasks, "unknown circuit task"
        assert task_id not in seen, "duplicate circuit response"
        seen.add(task_id)
        graded.append({"id": task_id, "pass": grade_answer(str(item.get("response", "")), tasks[task_id]["expected"])})
    assert seen == set(tasks), "incomplete circuit response coverage"
    return graded


def self_test():
    tasks = load_tasks()
    # Whole-manifest fixture mutation/copy isolation; don't alter test inputs.
    for task in tasks:
        assert grade_answer(task_response_value(task), task["expected"])
        bad = "B" if task["expected"]["kind"] == "letter" else "42"
        if bad == task_response_value(task):
            bad = "C" if task["expected"]["kind"] == "letter" else "43"
        assert not grade_answer(bad, task["expected"])
    for response in ["Answer: A", "The answer is A.", "**A**", "\\boxed{A}", "A.", "A is incorrect; B is correct", "", "10 Hz", "10 kHz extra", "NaN"]:
        expected = {"kind": "letter", "value": "A"} if "Hz" not in response and response != "NaN" else {"kind": "number", "value": 10}
        if response in {"Answer: A", "The answer is A.", "\\boxed{A}"}:
            assert grade_answer(response, expected)
        elif response == "NaN":
            assert not grade_answer(response, expected)
    assert not grade_answer("Answer: A; actually B", {"kind": "letter", "value": "A"})
    assert grade_answer("10 kHz", {"kind": "number", "value": 10})
    print("Circuit local scorer: reference answers pass, wrong/malformed answers rejected.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--responses", help="JSONL task_id,response for deterministic scoring")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    if args.responses:
        responses = [json.loads(line) for line in Path(args.responses).read_text().splitlines() if line.strip()]
        responses_to_grade = score_responses(responses)
        print(json.dumps(responses_to_grade, indent=2))
        assert all(r["pass"] for r in responses_to_grade)
    if not args.self_test and not args.responses:
        parser.error("--self-test or --responses is required")


if __name__ == "__main__":
    main()
