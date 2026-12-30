#!/usr/bin/env python3
"""Discover curated tasks; execute local checks or delegate preserved harnesses.

No inference/cost is incurred unless an explicit agent/model is supplied. Result
priorities remain per-source; no artificial weapon-system aggregate is made.
"""
from __future__ import annotations
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

from catalog import CATALOG, ROOT, TARGETS, validate, set_firmware_result
from local_eval import self_test as circuit_self_test
from hardware_verdict import hardware_pass
from compile_firmware import compile_for_hardware, binary_path


def cmd_list():
    for name, task in CATALOG.items():
        print(f"{name}\t{task['track']}\t{task['status']}")
    print("weapon-electrical-foundations/three-reviewed-problems\tcomponent\tlocal_scorer_ready")


def prepare_runtime():
    if os.path.isdir('/Applications/OrbStack.app/Contents/MacOS/xbin'):
        os.environ['PATH'] = '/Applications/OrbStack.app/Contents/MacOS/xbin:' + os.environ.get('PATH', '')
    if shutil.which('harbor') is None:
        raise SystemExit('uv tool install harbor==0.23.0')
    if shutil.which('docker') is None:
        raise SystemExit('A Linux Docker engine is required for hardware/provider tasks')


def run_harbor(task_id, agent, model):
    task = CATALOG[task_id]
    command = ['harbor', 'run', '-p', str(ROOT / task['path']), '-a', agent, '-e', 'docker', '--jobs-dir', str(ROOT / 'jobs')]
    if model:
        command.extend(['-m', model])
    return subprocess.call(command, cwd=ROOT)


def firmware_result(task_id, target):
    task = CATALOG[task_id]
    task_path = ROOT / task['path']
    started = f"{CATALOG[task_id]['source_id']}:{target}"
    if shutil.which('docker') is None:
        set_firmware_result(task['source_id'], target, 'unsupported', 'Docker not running; compilation-only is not a hardware pass', task_path)
        raise SystemExit('Docker unavailable')
    root = task_path.parents[1]
    kwargs = {'cwd': ROOT, 'stdout': subprocess.PIPE, 'stderr': subprocess.STDOUT, 'text': True}
    # EmbedGym's Vite optimizer/cache and browser harness are single-flight.
    # Parallel run.sh invocations can invalidate fresh frontend chunks. Serialize
    # all curated hardware tests with an advisory inter-process lock.
    import fcntl
    ROOT.joinpath('.cache').mkdir(exist_ok=True)
    with ROOT.joinpath('.cache/hardware-runs.lock').open('a') as lockfile:
        fcntl.flock(lockfile, fcntl.LOCK_EX)
        artifact = binary_path(task_path,target)
        if artifact is None:
            print('Compiling preserved reference using source toolchain:', target)
            artifact, compilation_output = compile_for_hardware(task_path,target)
            print(compilation_output[-4000:])
        if artifact is not None:
            result = subprocess.run(['bash', str(root / 'run.sh'), '--headless', '--firmware', str(artifact), str(task_path), target], **kwargs)
        else:
            result = subprocess.CompletedProcess(args=['compile-firmware'],returncode=1,stdout='Toolchain could not produce required hardware-test artifact')
        output = result.stdout or ''
        pass_verdict = next((line.strip() for line in reversed(output.splitlines())
                             if line.rstrip() == 'PASS' or line.startswith('PASS — ') or line.startswith('PASS all:')), None)
        passed = result.returncode == 0 and hardware_pass(output) and pass_verdict is not None
        if passed:
            set_firmware_result(task['source_id'], target, 'pass', pass_verdict, task_path)
        else:
            set_firmware_result(task['source_id'], target, 'fail', output[-1500:], task_path)
        print(output)
        print(started, 'complete')
        return passed


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('list')
    sub.add_parser('validate')
    check = sub.add_parser('firmware-baseline')
    check.add_argument('task', choices=[key for key,val in CATALOG.items() if val['source_id'] != 'gps_latlon_hold_on_fix_loss'])
    check.add_argument('--target', required=True, choices=TARGETS)
    hold = sub.add_parser('gps-hold')
    hold.add_argument('--target', required=True, choices=TARGETS)
    pcb = sub.add_parser('harbor')
    pcb.add_argument('task', choices=[key for key,val in CATALOG.items() if val['harness'] == 'harbor'])
    pcb.add_argument('--agent', required=True)
    pcb.add_argument('--model')
    args = parser.parse_args()
    if args.command == 'list':
        validate();cmd_list()
    elif args.command == 'validate':
        validate();circuit_self_test()
        assert sum(1 for t in CATALOG.values() if t['status'] == 'reference_pass') >= 2
        print('Catalog and local deterministic problems verified; original harness references are independently checked separately.')
    else:
        prepare_runtime();validate(require_current_firmware=False);circuit_self_test()
    if args.command == 'firmware-baseline':
        raise SystemExit(0 if firmware_result(args.task,args.target) else 1)
    elif args.command == 'gps-hold':
        raise SystemExit(0 if firmware_result('weapon-firmware/gps-outage-hold',args.target) else 1)
    elif args.command == 'harbor':
        raise SystemExit(run_harbor(args.task,args.agent,args.model))

if __name__ == '__main__':
    main()
