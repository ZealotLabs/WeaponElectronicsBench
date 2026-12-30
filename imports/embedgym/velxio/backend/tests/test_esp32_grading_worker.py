"""Unit tests for the ESP32 worker's grading (testbench) mode: QEMU argv
construction. Pure-Python — no QEMU library or firmware involved; the
run-to-virtual-time behavior itself is covered by the live probe
(EmbedGym's selftests/probes/esp32s3_espidf/worker_probe.py).
"""
from __future__ import annotations

import pytest

from app.services.esp32_worker import build_qemu_args


def args_for(machine: str, *, grading: bool = False, wifi: bool = False,
             port: int = 0, ap_port: int = 0) -> list[bytes]:
    efuse = '/tmp/fw.efuse.bin' if machine.startswith('esp32s3') else None
    return build_qemu_args(machine, b'/romdir', '/tmp/fw.bin', wifi, port,
                           ap_port, grading, efuse)


def test_base_args_shape() -> None:
    args = args_for('esp32s3-picsimlab')
    assert args[:5] == [b'qemu', b'-M', b'esp32s3-picsimlab', b'-nographic',
                        b'-L']
    assert b'/romdir' in args
    assert b'file=/tmp/fw.bin,if=mtd,format=raw' in args


def test_s3_binds_efuse_image_by_global() -> None:
    args = args_for('esp32s3-picsimlab')
    drive = args[args.index(b'-global') - 1]
    assert drive == b'file=/tmp/fw.efuse.bin,if=none,format=raw,id=efuse'
    assert args[args.index(b'-global') + 1] == \
        b'driver=nvram.esp32s3.efuse,property=drive,value=efuse'

    for machine in ('esp32-picsimlab', 'esp32c3-picsimlab'):
        assert b'-global' not in args_for(machine), machine


def test_efuse_image_required_for_s3_only() -> None:
    with pytest.raises(ValueError):
        build_qemu_args('esp32s3-picsimlab', b'/romdir', '/tmp/fw.bin', False,
                        0, 0, True, None)
    with pytest.raises(ValueError):
        build_qemu_args('esp32-picsimlab', b'/romdir', '/tmp/fw.bin', False,
                        0, 0, True, '/tmp/fw.efuse.bin')


def test_grading_adds_start_paused_and_icount() -> None:
    args = args_for('esp32s3-picsimlab', grading=True)
    assert b'-S' in args
    icount = args[args.index(b'-icount') + 1]
    assert icount == b'shift=3,sleep=off,align=off'
    assert args[args.index(b'-seed') + 1] == b'1'


def test_grading_icount_applies_to_all_machines() -> None:
    for machine in ('esp32-picsimlab', 'esp32s3-picsimlab',
                    'esp32c3-picsimlab'):
        args = args_for(machine, grading=True)
        assert b'-S' in args, machine
        assert args[args.index(b'-icount') + 1] == \
            b'shift=3,sleep=off,align=off', machine


def test_non_grading_keeps_c3_icount_only() -> None:
    c3 = args_for('esp32c3-picsimlab')
    assert c3[c3.index(b'-icount') + 1] == b'3'
    assert b'-S' not in c3

    for machine in ('esp32-picsimlab', 'esp32s3-picsimlab'):
        args = args_for(machine)
        assert b'-icount' not in args, machine
        assert b'-S' not in args, machine


def test_wifi_nic_model_per_machine() -> None:
    args = args_for('esp32-picsimlab', wifi=True, port=18080)
    nic = args[args.index(b'-nic') + 1]
    assert b'model=esp32_wifi' in nic
    assert b'hostfwd=tcp::18080-192.168.4.15:80' in nic

    c3 = args_for('esp32c3-picsimlab', wifi=True)
    assert b'model=esp32c3_wifi' in c3[c3.index(b'-nic') + 1]

    s3 = args_for('esp32s3-picsimlab', wifi=True)
    assert b'model=esp32s3_wifi' in s3[s3.index(b'-nic') + 1]


def test_wifi_forwards_station_and_softap_addresses() -> None:
    args = args_for('esp32s3-picsimlab', wifi=True, port=18080, ap_port=18081)
    nic = args[args.index(b'-nic') + 1]
    assert b'hostfwd=tcp::18080-192.168.4.15:80' in nic
    assert b'hostfwd=tcp::18081-192.168.4.1:80' in nic

    sta_only = args_for('esp32s3-picsimlab', wifi=True, port=18080)
    assert b'192.168.4.1:80' not in sta_only[sta_only.index(b'-nic') + 1]


def test_c3_wifi_rejected_in_grading() -> None:
    with pytest.raises(ValueError):
        args_for('esp32c3-picsimlab', grading=True, wifi=True)


def test_wifi_nic_rejects_machine_without_model() -> None:
    with pytest.raises(ValueError):
        args_for('esp32s2-picsimlab', wifi=True)
