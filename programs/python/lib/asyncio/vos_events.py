"""The event loop of asyncio in vos.js: timers, tasks, queues, signals.  There are no sockets to watch and no threads to be
woken by, so the loop runs what is ready and sleeps until the next timer."""
import signal
import socket
import time

from . import base_events
from . import events

__all__ = ('SelectorEventLoop', 'DefaultEventLoopPolicy')

_NAP = 0.05         # a handler of a signal may put work into the loop while it sleeps: it is seen after this time


class _Clock:
    """What a selector is for the loops of CPython, with nobody to wait for but the clock."""

    def __init__(self, loop):
        self._loop = loop

    def select(self, timeout=None):
        loop = self._loop
        if timeout is None and not loop._signals:
            raise RuntimeError('every coroutine waits, and nothing can wake them: '
                               'there are no sockets and no threads in vos.js')
        end = None if timeout is None else time.monotonic() + timeout
        while not loop._ready:
            left = _NAP if end is None else end - time.monotonic()
            if left <= 0:
                break
            time.sleep(min(left, _NAP))
        return []

    def close(self):
        pass


class SelectorEventLoop(base_events.BaseEventLoop):

    def __init__(self, selector=None):
        super().__init__()
        self._signals = {}
        self._selector = _Clock(self)

    def _process_events(self, event_list):
        pass

    def _write_to_self(self):
        pass

    def close(self):
        for sig in list(self._signals):
            self.remove_signal_handler(sig)
        super().close()

    def add_signal_handler(self, sig, callback, *args):
        self._check_closed()
        handle = events.Handle(callback, args, self, None)
        signal.signal(sig, lambda *_: self._add_callback(handle))
        self._signals[sig] = handle

    def remove_signal_handler(self, sig):
        if self._signals.pop(sig, None) is None:
            return False
        signal.signal(sig, signal.default_int_handler if sig == signal.SIGINT else signal.SIG_DFL)
        return True

    def run_in_executor(self, executor, func, *args):
        if executor is not None:
            return super().run_in_executor(executor, func, *args)
        self._check_closed()
        raise RuntimeError('there are no threads in vos.js: call the function itself, without to_thread or run_in_executor')

    async def getaddrinfo(self, host, port, *, family=0, type=0, proto=0, flags=0):
        return socket.getaddrinfo(host, port, family, type, proto, flags)       # says that there is no network

    async def getnameinfo(self, sockaddr, flags=0):
        return socket.getnameinfo(sockaddr, flags)

    async def subprocess_exec(self, *args, **kwargs):
        raise NotImplementedError('asyncio cannot run programs in vos.js: use the module subprocess')

    subprocess_shell = subprocess_exec


class DefaultEventLoopPolicy(events.BaseDefaultEventLoopPolicy):
    _loop_factory = SelectorEventLoop
