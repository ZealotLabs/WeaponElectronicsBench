"""Fingerprint-complete per-target hardware evidence, with fresh reruns permitted."""
import json
from pathlib import Path
import shutil
import pytest
from tools import catalog


def test_current_full_hardware_evidence():
    catalog.validate()


def test_missing_or_failed_target_cannot_inherit_complete_status(tmp_path, monkeypatch):
    original=json.loads(catalog.REPORT_PATH.read_text())
    for task_id, rows in original['firmware'].items():
        assert len(rows)==len(catalog.TARGETS)
        assert all(row['status']=='pass' for row in rows)
    rows=original['firmware']['gps_latlon']
    removed=rows.pop()
    failed=original['firmware']['hcsr04_find_distance'][0]
    failed['status']='fail'
    report=tmp_path/'report.json'
    report.write_text(json.dumps(original))
    monkeypatch.setattr(catalog,'REPORT_PATH',report)
    with pytest.raises(AssertionError):
        catalog.validate()
    catalog.validate(require_current_firmware=False)
    rows.append(removed)
    failed['status']='pass'
    report.write_text(json.dumps(original))
    catalog.validate()


def test_edited_task_requires_new_hardware_evidence(tmp_path, monkeypatch):
    task_id='weapon-firmware/gps-navigation'
    original_path=catalog.ROOT/catalog.CATALOG[task_id]['path']
    copied=tmp_path/'gps_latlon'
    shutil.copytree(original_path,copied)
    source=copied/'atmega2560_arduino/code/code.ino'
    source.write_text(source.read_text()+'\n// changed input requires verification')
    monkeypatch.setitem(catalog.CATALOG[task_id],'path',copied)
    with pytest.raises(AssertionError):
        catalog.validate()
    catalog.validate(require_current_firmware=False)
