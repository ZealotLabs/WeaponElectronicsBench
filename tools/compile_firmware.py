"""Compile only selected reference artifacts, with no LLM/provider invocation."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
from catalog import ROOT

ENGINE = ROOT / 'imports/embedgym'
TARGETS = json.loads((ENGINE / 'harness/targets.json').read_text())
FRAMEWORK_TAGS = json.loads((ENGINE / '.weapon-electronics-source.json').read_text())['published_image_tags']
ARDUINO_IMAGE = f"ghcr.io/functions-lab/embedgym-env-arduino:{FRAMEWORK_TAGS['env']}"


def source_fingerprint(task: Path, target: str):
    """Hash all task inputs for this target, including pins and firmware sources."""
    digest = hashlib.sha256()
    for file in sorted((task/target).rglob('*')):
        if file.is_file():
            digest.update(str(file.relative_to(task)).encode())
            digest.update(file.read_bytes())
    return digest.hexdigest()


def cache_fingerprint_path(task: Path, target: str):
    return ROOT/'.cache/compiled'/task.name/target/'reference-source.sha256'


def record_source_fingerprint(task: Path, target: str):
    cache_fingerprint_path(task, target).write_text(source_fingerprint(task, target))


def compile_for_hardware(task: Path, target: str):
    info = TARGETS[target]
    if info['compiler'] == 'backend_compile':
        out = ROOT / '.cache/compiled' / task.name / target / info['artifact']
        out.parent.mkdir(parents=True, exist_ok=True)
        command = ['python3', str(ENGINE/'harness/backend_compile.py'), str(task/target), '--api-base', 'http://localhost:8001/api',
                   '--src-dir', info['firmware_source'].split('/')[0], '--fqbn', info['fqbn'], '--out', str(out)]
        result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    elif info['compiler'] == 'arduino-cli':
        scratch = ROOT / '.cache/compiled' / task.name / target
        scratch.mkdir(parents=True, exist_ok=True)
        command = ['arduino-cli','compile','--fqbn',info['fqbn'],'--output-dir','/out',f'/task/{target}/code']
        if task.name in {'gps_latlon','gps_latlon_hold_on_fix_loss'} and target.startswith('atmega'):
            quoted = ["'" + arg.replace("'", "'\\''") + "'" for arg in command]
            command = ['sh','-lc',"arduino-cli lib install 'Adafruit GPS Library' && exec "+' '.join(quoted)]
        result = subprocess.run(['docker','run','--rm','-v',f'{task}/:/task:ro','-v',f'{scratch}:/out',ARDUINO_IMAGE,*command], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,text=True)
    else:
        raise RuntimeError(info)
    if result.returncode != 0:
        output = result.stdout[-4000:]
        (ROOT / '.cache/compiled/firmware-failures.log').open('a').write(f'{task.name}:{target}\n{output}\n')
        return None, result.stdout
    if info['compiler'] == 'backend_compile':
        record_source_fingerprint(task, target)
        return out, result.stdout
    name=output_candidates(task,target)
    if name.is_file():
        record_source_fingerprint(task, target)
        return name,result.stdout
    candidates=[p for p in name.parent.iterdir() if p.suffix in {'.hex','.elf','.bin'}]
    return None,result.stdout+'\nExpected hardware-test artifact missing: '+repr(candidates)


def output_candidates(task,target):
    scratch=ROOT/'.cache/compiled'/task.name/target
    if TARGETS[target]['compiler'] == 'backend_compile': return scratch/TARGETS[target]['artifact']
    if target == 'nrf52840_arduino': return scratch/'code.ino.merged.elf'
    if target.startswith('esp32s3_'): return scratch/'code.ino.merged.bin'
    return scratch/'code.ino.hex'


def binary_path(task,target):
    candidate=output_candidates(task,target)
    fingerprint=cache_fingerprint_path(task,target)
    if not fingerprint.is_file() or fingerprint.read_text() != source_fingerprint(task,target):
        return None
    return candidate if candidate.is_file() else None
