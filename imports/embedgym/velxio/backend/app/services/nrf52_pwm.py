"""
nrf52_pwm.py — the part of the nRF52840 PWM model that needs no Renode: what a
channel's waveform is, and whether the frontend has heard it already. The
register model is `Pwm` in nrf52_worker.py.
"""

PWM_CLOCK_HZ = 16_000_000
PWM_PRESCALER_MAX = 7  # PRESCALER n divides the clock by 2**n
PWM_COUNTERTOP_MIN, PWM_COUNTERTOP_MAX = 3, 32767
PWM_MODE_UP, PWM_MODE_UP_AND_DOWN = 0, 1
PWM_SHORTS_LOOP_MASK = 0b01100  # LOOPSDONE_SEQSTART0, LOOPSDONE_SEQSTART1


def pwm_frequency_hz(prescaler: int, countertop: int, mode: int) -> float:
    """The counter runs at 16 MHz / 2**PRESCALER. A period is COUNTERTOP ticks
    counting up, and twice that counting up and down."""
    if not 0 <= prescaler <= PWM_PRESCALER_MAX:
        raise ValueError(f'pwm: PRESCALER {prescaler} is outside 0..{PWM_PRESCALER_MAX}')
    if not PWM_COUNTERTOP_MIN <= countertop <= PWM_COUNTERTOP_MAX:
        raise ValueError(f'pwm: COUNTERTOP {countertop} is outside {PWM_COUNTERTOP_MIN}..{PWM_COUNTERTOP_MAX}')
    if mode == PWM_MODE_UP:
        ticks = countertop
    elif mode == PWM_MODE_UP_AND_DOWN:
        ticks = 2 * countertop
    else:
        raise ValueError(f'pwm: MODE {mode} is neither Up nor UpAndDown')
    return PWM_CLOCK_HZ / (2 ** prescaler * ticks)


def check_pwm_shorts(shorts: int) -> None:
    """A loop short repeats a LOOP forever, and `Pwm` accepts a LOOP only over
    two equal sequences, so the repeat is the waveform already reported. A
    stop short (SEQEND0_STOP, SEQEND1_STOP, LOOPSDONE_STOP) ends the waveform
    after a finite playback, and the model has no playback timeline."""
    if shorts & ~PWM_SHORTS_LOOP_MASK:
        raise ValueError(f'pwm: SHORTS {shorts:#x} stops a playback, which is not modeled')


PWM_SILENT = (0.0, 0.0)


class PwmOutputs:
    """Each channel's (duty, frequency), the pin its PSEL names, and what every
    pin last heard. Only a pin whose waveform differs from what it heard is
    reported: the driver rewrites the sequence on every pwm_set_pulse_dt, and
    the transcript must stay comparable."""

    def __init__(self) -> None:
        self.waveform = {}
        self.pin = {}
        self.heard = {}

    def drive(self, channel: int, duty: float, frequency: float) -> list:
        """The (pin, duty, frequency) reports the change causes. A constant
        level has no waveform, so its frequency is 0."""
        if duty in (0.0, 1.0):
            frequency = 0.0
        self.waveform[channel] = (duty, frequency)
        return self._reports()

    def route(self, channel: int, pin) -> list:
        """`pin` None disconnects the channel. The pin it leaves goes silent
        and the pin it reaches hears the channel's waveform."""
        if pin is None:
            self.pin.pop(channel, None)
        else:
            for other, taken in self.pin.items():
                if other != channel and taken == pin:
                    raise ValueError(f'pwm: OUT[{other}] and OUT[{channel}] both on pin {pin} is not modeled')
            self.pin[channel] = pin
        return self._reports()

    def silence(self) -> list:
        self.waveform = {}
        return self._reports()

    def _reports(self) -> list:
        wanted = dict.fromkeys(self.heard, PWM_SILENT)
        for channel, pin in self.pin.items():
            wanted[pin] = self.waveform.get(channel, PWM_SILENT)
        reports = [(pin, *output) for pin, output in wanted.items()
                   if self.heard.get(pin, PWM_SILENT) != output]
        self.heard = {pin: output for pin, output in wanted.items() if output != PWM_SILENT}
        return reports
