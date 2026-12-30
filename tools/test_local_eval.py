"""Circuit source-key, scorer-format, and response-coverage checks."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import pytest
from tools import local_eval


def test_local_scorer_formatting_and_integrity():
    local_eval.self_test()
    assert local_eval.grade_answer("**A**", {"kind": "letter", "value": "A"})
    assert local_eval.grade_answer("Answer: A", {"kind": "letter", "value": "A"})
    assert not local_eval.grade_answer("10Hz", {"kind": "number", "value": 10})


def test_mutated_answer_keys_are_rejected(tmp_path, monkeypatch):
    copied = tmp_path/'benchmarks/electrical-foundations'
    shutil.copytree(local_eval.ROOT/'benchmarks/electrical-foundations', copied)
    tasks = local_eval.load_tasks()
    manifest = json.loads((copied/'tasks.json').read_text())
    for task in manifest:
        task['expected']['value'] = 'B' if task['expected']['kind'] == 'letter' else 42
    (copied/'tasks.json').write_text(json.dumps(manifest))
    monkeypatch.setattr(local_eval, 'ROOT', tmp_path)
    with pytest.raises(AssertionError):
        local_eval.load_tasks()
    monkeypatch.setattr(local_eval, 'ROOT', Path(__file__).resolve().parents[1])
    raw = (copied/'source-problems.jsonl').read_text().splitlines()
    first = json.loads(raw[0]); first['solution'] = 'B'; raw[0] = json.dumps(first)
    (copied/'source-problems.jsonl').write_text('\n'.join(raw)+'\n')
    monkeypatch.setattr(local_eval, 'ROOT', tmp_path)
    with pytest.raises(AssertionError):
        local_eval.load_tasks()


def test_duplicate_response_cannot_substitute_for_missing_tasks(tmp_path):
    first = local_eval.load_tasks()[0]
    duplicate = json.dumps({'id': first['id'], 'response': first['expected']['value']})
    with pytest.raises(AssertionError):
        local_eval.score_responses([json.loads(duplicate)] * 3)
    responses = tmp_path/'duplicate.jsonl'
    responses.write_text((duplicate+'\n') * 3)
    for script in ['local_eval.py', 'model_inference.py']:
        command = [sys.executable, str(Path(__file__).resolve().parent/script)]
        if script.endswith('model_inference.py'):
            command.extend(['--model', 'explicit-test-model', '--score-only'])
        command.extend(['--responses', str(responses)])
        result = subprocess.run(command, capture_output=True, text=True)
        assert result.returncode != 0, result.stdout


def test_complete_response_coverage_still_works():
    responses = [{'id': task['id'], 'response': local_eval.task_response_value(task)} for task in local_eval.load_tasks()]
    assert all(row['pass'] for row in local_eval.score_responses(responses))
