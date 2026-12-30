"""
Tests for app/services/nrf52_pwm.py: the waveform the nRF52840 PWM registers
describe, and which pin reports reach the frontend.

The Zephyr cases are what pwm_nrfx.c programs for pwm_set_dt(): period_cycles =
period_ns * 16 MHz / 1e9, halved with PRESCALER incremented until it fits
COUNTERTOP's 15 bits.
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent.parent.parent / 'backend'))

from app.services.nrf52_pwm import (
    PWM_MODE_UP,
    PWM_MODE_UP_AND_DOWN,
    PwmOutputs,
    check_pwm_shorts,
    pwm_frequency_hz,
)


def zephyr_registers(hz: int) -> tuple:
    period_ns = 1_000_000_000 // hz  # PWM_HZ
    countertop = period_ns * 16_000_000 // 1_000_000_000
    prescaler = 0
    while countertop > 32767:
        countertop >>= 1
        prescaler += 1
    return prescaler, countertop


class PwmFrequencyTest(unittest.TestCase):
    def test_every_prescaler_halves_the_clock(self):
        for prescaler in range(8):
            self.assertEqual(pwm_frequency_hz(prescaler, 16000, PWM_MODE_UP), 1000 / 2 ** prescaler)

    def test_up_and_down_counts_the_period_twice(self):
        for prescaler in range(8):
            self.assertEqual(pwm_frequency_hz(prescaler, 16000, PWM_MODE_UP_AND_DOWN),
                             500 / 2 ** prescaler)

    def test_countertop_bounds(self):
        self.assertEqual(pwm_frequency_hz(0, 3, PWM_MODE_UP), 16_000_000 / 3)
        self.assertEqual(pwm_frequency_hz(0, 32767, PWM_MODE_UP), 16_000_000 / 32767)
        self.assertEqual(pwm_frequency_hz(7, 32767, PWM_MODE_UP_AND_DOWN), 125_000 / 65534)
        for countertop in (0, 2, 32768):
            with self.assertRaises(ValueError):
                pwm_frequency_hz(0, countertop, PWM_MODE_UP)

    def test_prescaler_and_mode_outside_the_register_fields_raise(self):
        for prescaler in (-1, 8):
            with self.assertRaises(ValueError):
                pwm_frequency_hz(prescaler, 16000, PWM_MODE_UP)
        with self.assertRaises(ValueError):
            pwm_frequency_hz(0, 16000, 2)

    def test_zephyr_registers_at_audio_frequencies(self):
        cases = {
            2000: (0, 8000, 2000.0),
            1600: (0, 10000, 1600.0),
            1000: (0, 16000, 1000.0),
            550: (0, 29090, 16_000_000 / 29090),
            400: (1, 20000, 400.0),
            375: (1, 21333, 8_000_000 / 21333),
            100: (3, 20000, 100.0),
        }
        for hz, (prescaler, countertop, modeled) in cases.items():
            self.assertEqual(zephyr_registers(hz), (prescaler, countertop))
            frequency = pwm_frequency_hz(prescaler, countertop, PWM_MODE_UP)
            self.assertEqual(frequency, modeled)
            self.assertAlmostEqual(frequency / hz, 1.0, delta=0.0001)


class PwmOutputsTest(unittest.TestCase):
    def routed(self, channel=0, pin=47):
        outputs = PwmOutputs()
        self.assertEqual(outputs.route(channel, pin), [])
        return outputs

    def test_first_waveform_is_reported(self):
        self.assertEqual(self.routed().drive(0, 0.5, 1000.0), [(47, 0.5, 1000.0)])

    def test_identical_repeat_is_silent(self):
        outputs = self.routed()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.drive(0, 0.5, 1000.0), [])

    def test_frequency_change_with_the_same_duty_is_reported(self):
        outputs = self.routed()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.drive(0, 0.5, 1600.0), [(47, 0.5, 1600.0)])

    def test_duty_change_with_the_same_frequency_is_reported(self):
        outputs = self.routed()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.drive(0, 0.25, 1000.0), [(47, 0.25, 1000.0)])

    def test_a_constant_level_has_no_frequency(self):
        outputs = self.routed()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.drive(0, 0.0, 1000.0), [(47, 0.0, 0.0)])
        self.assertEqual(outputs.drive(0, 1.0, 1000.0), [(47, 1.0, 0.0)])

    def test_an_idle_channel_stays_silent_whatever_the_counter_does(self):
        outputs = self.routed(channel=1)
        self.assertEqual(outputs.drive(1, 0.0, 1000.0), [])
        self.assertEqual(outputs.drive(1, 0.0, 1600.0), [])

    def test_channels_are_independent(self):
        outputs = self.routed()
        outputs.route(1, 13)
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.drive(1, 0.5, 1000.0), [(13, 0.5, 1000.0)])

    def test_a_disconnected_channel_reports_nothing(self):
        outputs = PwmOutputs()
        self.assertEqual(outputs.drive(0, 0.5, 1000.0), [])

    def test_a_waveform_started_while_disconnected_is_reported_at_the_connect(self):
        outputs = PwmOutputs()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.route(0, 47), [(47, 0.5, 1000.0)])

    def test_a_reroute_silences_the_old_pin_before_the_new_one_hears_the_waveform(self):
        outputs = self.routed()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.route(0, 13), [(47, 0.0, 0.0), (13, 0.5, 1000.0)])

    def test_a_disconnect_silences_the_pin_and_a_reconnect_restores_it(self):
        outputs = self.routed()
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.route(0, None), [(47, 0.0, 0.0)])
        self.assertEqual(outputs.route(0, 47), [(47, 0.5, 1000.0)])

    def test_a_reroute_of_a_silent_channel_reports_nothing(self):
        outputs = self.routed()
        self.assertEqual(outputs.route(0, 13), [])
        self.assertEqual(outputs.route(0, None), [])

    def test_silence_reports_only_the_pins_that_heard_a_waveform(self):
        outputs = self.routed()
        outputs.route(1, 13)
        outputs.drive(0, 0.5, 1000.0)
        self.assertEqual(outputs.silence(), [(47, 0.0, 0.0)])
        self.assertEqual(outputs.silence(), [])
        self.assertEqual(outputs.drive(0, 0.5, 1000.0), [(47, 0.5, 1000.0)])

    def test_two_channels_on_one_pin_raise(self):
        outputs = self.routed()
        with self.assertRaises(ValueError):
            outputs.route(1, 47)
        self.assertEqual(outputs.route(0, 47), [])


class PwmShortsTest(unittest.TestCase):
    def test_zephyr_and_loop_shorts_are_accepted(self):
        for shorts in (0, 0b00100, 0b01000, 0b01100):
            check_pwm_shorts(shorts)

    def test_stop_shorts_raise(self):
        for shorts in (0b00001, 0b00010, 0b10000, 0b10100):
            with self.assertRaises(ValueError):
                check_pwm_shorts(shorts)


if __name__ == '__main__':
    unittest.main()
