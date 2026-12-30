import pytest

from app.services.esp32_worker import GpioOwners, sensor_gpios

KEYPAD_NODES = {
    'r2_pin': 10, 'r3_pin': 11, 'r4_pin': 13,
    'c1_pin': 14, 'c2_pin': 12, 'c3_pin': 43, 'c4_pin': 44,
}


class TestGpioOwners:
    def test_disjoint_claims_coexist(self):
        owners = GpioOwners()
        owners.claim('dht11@4', [4])
        owners.claim('hc-sr04@5', [5, 18])

    def test_second_owner_on_a_claimed_pin_raises(self):
        owners = GpioOwners()
        owners.claim('membrane-keypad@9', [9, 10, 11, 13, 14, 12, 43, 44])
        with pytest.raises(ValueError) as exc:
            owners.claim('dht11@12', [12])
        assert 'GPIO12' in str(exc.value)
        assert 'dht11@12' in str(exc.value)
        assert 'membrane-keypad@9' in str(exc.value)

    def test_same_owner_reclaim_is_allowed(self):
        owners = GpioOwners()
        owners.claim('ky-040@6', [6, 7, 8])
        owners.claim('ky-040@6', [6, 7, 8])

    def test_release_frees_the_pins_for_another_owner(self):
        owners = GpioOwners()
        owners.claim('membrane-keypad@9', [9, 12])
        owners.release('membrane-keypad@9')
        owners.claim('dht11@12', [12])

    def test_a_rejected_claim_leaves_no_partial_ownership(self):
        owners = GpioOwners()
        owners.claim('dht11@4', [4])
        with pytest.raises(ValueError):
            owners.claim('hc-sr04@5', [5, 4])
        # GPIO5 was in the rejected claim, so it must still be free.
        owners.claim('ds18b20@5', [5])


class TestSensorGpios:
    def test_keypad_claims_every_wired_node(self):
        assert sensor_gpios('membrane-keypad', 9, dict(KEYPAD_NODES)) == [9, 10, 11, 13, 14, 12, 43, 44]

    def test_keypad_skips_an_unwired_node(self):
        nodes = dict(KEYPAD_NODES)
        del nodes['c3_pin']
        assert sensor_gpios('membrane-keypad', 9, nodes) == [9, 10, 11, 13, 14, 12, 44]

    def test_hcsr04_claims_trigger_and_echo(self):
        assert sensor_gpios('hc-sr04', 5, {'echo_pin': 18}) == [5, 18]

    def test_ky040_claims_the_switch_only_when_wired(self):
        assert sensor_gpios('ky-040', 6, {'dt_pin': 7, 'sw_pin': 8}) == [6, 7, 8]
        assert sensor_gpios('ky-040', 6, {'dt_pin': 7}) == [6, 7]

    def test_i2c_part_claims_its_interrupt_pin_but_not_its_address_slot(self):
        assert sensor_gpios('ltr390', 205, {'int_pin': 4}) == [4]
        assert sensor_gpios('ltr390', 205, {}) == []

    def test_plain_i2c_part_claims_nothing(self):
        assert sensor_gpios('bme280', 206, {}) == []

    def test_single_pin_part_claims_its_pin(self):
        assert sensor_gpios('pir-motion-sensor', 21, {}) == [21]

    def test_epaper_skips_unwired_pins(self):
        pins = {'dc_pin': 7, 'cs_pin': 8, 'rst_pin': 9, 'busy_pin': -1}
        assert sensor_gpios('epaper-ssd168x', 7, pins) == [7, 8, 9]

    def test_uart_part_claims_its_tx_pin_and_the_wired_extras(self):
        assert sensor_gpios('pa1616s', 4, {'rx_pin': 5, 'fix_pin': 6}) == [4, 5, 6]
        assert sensor_gpios('pa1616s', 4, {}) == [4]

    def test_custom_chip_claims_nothing(self):
        assert sensor_gpios('custom-chip', 0, {}) == []

    def test_unknown_type_raises(self):
        with pytest.raises(ValueError, match='unknown sensor_type'):
            sensor_gpios('not-a-part', 4, {})
