"""Authoritative per-test verdict parsing for EmbedGym's human-readable result."""
import re

PASS_LINE = re.compile(
    r'PASS|PASS — [1-9][0-9]* passed, 0 failed|PASS all: pass=[1-9][0-9]* fail=0'
)
def hardware_pass(output):
    return any(PASS_LINE.fullmatch(line.strip()) for line in output.splitlines())


def self_test():
    assert hardware_pass('PASS')
    assert hardware_pass('PASS — 14 passed, 0 failed')
    assert hardware_pass('PASS all: pass=5 fail=0')
    assert not hardware_pass('PASS — 0 passed, 0 failed')
    assert not hardware_pass('PASS all: pass=0 fail=0')
    assert not hardware_pass('PREFIX PASS — 5 passed, 0 failed')
    assert not hardware_pass('FAIL — 5 passed, 1 failed')
    assert not hardware_pass('PASS earlier\nCompiler crash')
    assert not hardware_pass('PASSing compilation only')

self_test()
