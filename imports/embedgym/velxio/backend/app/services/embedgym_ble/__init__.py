"""Base class for a BLE task's peer.py, loaded by nrf52_worker.py.

A peer.py defines exactly one BlePeer subclass: the BLE device on the other
side of the board (a phone, a sensor tag, a beacon). `self.device` is its
Bumble Device; its controller shares the board's radio medium. Peer code runs
on the worker's virtual-time asyncio loop, in lockstep with the emulation:
asyncio timers keep virtual time, and nothing may use threads or the wall
clock.

  setup()        sync, at load (virtual t = 0, before the board boots): state
                 and handlers. The controller is not powered on yet.
  async start()  spawned once the controller is powered on: what the device
                 does by itself (scan, connect, advertise).
  @action        zero-argument and sync, returns at once: `do <peer>.<name>`.
                 BLE work goes into coroutines it spawns.
  @check         zero-argument and sync: a value `expect <peer>.<name>` reads.
  state()        number/bool/str values under the same keys on every call.

An exception in setup() fails the load. One anywhere else in the peer (an
action, a spawned task, a GATT or event callback, an ERROR from Bumble's
logger) fails the next action or state read, and every one after. Never
raise on what the board sends; record it for a check.
"""


def action(fn):
    """A zero-argument method that test.jsonl runs with `do <peer>.<name>`."""
    fn.embedgym_kind = 'action'
    return fn


def check(fn):
    """A zero-argument method whose value a state read reports under its name."""
    fn.embedgym_kind = 'check'
    return fn


class BlePeer:
    # Both set by the worker before setup().
    device = None
    _runtime = None

    def setup(self) -> None:
        pass

    async def start(self) -> None:
        pass

    def state(self) -> dict:
        return {}

    def spawn(self, coro):
        """Runs `coro` as a task on the peer's loop; what it raises is a peer error."""
        return self._runtime.spawn(coro)

    def now_ms(self) -> float:
        """Virtual ms on the board's clock, 0 at its reset."""
        return self._runtime.now_ms()


__all__ = ['BlePeer', 'action', 'check']
