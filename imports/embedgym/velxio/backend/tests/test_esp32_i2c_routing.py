import pytest

from app.services.esp32_worker import i2c_pins_match, sensor_i2c_pins


def routes(sda=38, scl=39, sda_signal=90, scl_signal=89):
    inputs, outputs = [0] * 256, [256] * 49
    for pin, signal in ((sda, sda_signal), (scl, scl_signal)):
        inputs[signal] = 0x80 | pin
        outputs[pin] = signal
    return inputs, outputs


def test_s3_requires_both_connected_pins_and_the_correct_controller():
    inputs, outputs = routes()
    assert i2c_pins_match('esp32s3-picsimlab', 0, 38, 39, inputs, outputs)
    for bus, sda, scl in [(0, 1, 2), (0, 39, 38), (0, 38, 1), (0, 1, 39), (1, 38, 39)]:
        assert not i2c_pins_match('esp32s3-picsimlab', bus, sda, scl, inputs, outputs)


@pytest.mark.parametrize('side,index,mask', [
    ('input', 90, 0x80), ('input', 89, 0x80),
    ('input', 90, 0x40), ('output', 38, 0x200), ('output', 39, 0x200),
])
def test_disconnected_or_inverted_signal_does_not_reach_the_sensor(side, index, mask):
    inputs, outputs = routes()
    (inputs if side == 'input' else outputs)[index] ^= mask
    assert not i2c_pins_match('esp32s3-picsimlab', 0, 38, 39, inputs, outputs)


@pytest.mark.parametrize('machine,bus,sda_signal,scl_signal', [
    ('esp32-picsimlab', 0, 30, 29), ('esp32-picsimlab', 1, 96, 95),
    ('esp32c3-picsimlab', 0, 54, 53), ('esp32s3-picsimlab', 1, 92, 91),
])
def test_chip_specific_signal_indices(machine, bus, sda_signal, scl_signal):
    inputs, outputs = routes(4, 5, sda_signal, scl_signal)
    assert i2c_pins_match(machine, bus, 4, 5, inputs, outputs)


def test_missing_wiring_is_an_error():
    assert sensor_i2c_pins({'sda_pin': 38, 'scl_pin': 39}) == (38, 39)
    for pins in [{}, {'sda_pin': 38}, {'sda_pin': None, 'scl_pin': 39},
                 {'sda_pin': 38, 'scl_pin': 38}, {'sda_pin': -1, 'scl_pin': 39}]:
        with pytest.raises(ValueError, match='sda_pin and scl_pin'):
            sensor_i2c_pins(pins)
