"""Reject compilation-only text and zero-test or failed hardware verdicts."""
from hardware_verdict import self_test


def test_hardware_verdicts():
    self_test()
