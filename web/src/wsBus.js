// One shared dashboard WebSocket lives in App.jsx. Other views subscribe to its
// messages here instead of opening their own sockets.
const listeners = new Set();
const statusListeners = new Set();
let live = false;

export function onWsMessage(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emitWsMessage(msg) {
  for (const fn of [...listeners]) {
    try { fn(msg); } catch { /* listener errors must not break the socket */ }
  }
}

// Connection state of the shared socket, so views poll only while it is down.
export function setWsLive(next) {
  const value = Boolean(next);
  if (value === live) return;
  live = value;
  for (const fn of [...statusListeners]) {
    try { fn(live); } catch { /* ignore */ }
  }
}

export function isWsLive() {
  return live;
}

export function onWsStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}
