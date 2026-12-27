// One shared dashboard WebSocket lives in App.jsx. Other views subscribe to its
// messages here instead of opening their own sockets.
const listeners = new Set();

export function onWsMessage(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emitWsMessage(msg) {
  for (const fn of [...listeners]) {
    try { fn(msg); } catch { /* listener errors must not break the socket */ }
  }
}
