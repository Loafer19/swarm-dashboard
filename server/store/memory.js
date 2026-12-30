// In-memory live snapshot, log cursors, and history cache shared by routes and the socket.

export function createMemory() {
  return {
    state: null,
    stateHash: "",
    snapshotCache: null,
    lastError: null,
    wss: null,
    telegram: null,
    sendAll: () => {},
    logCursors: new Map(),
    historyCache: { key: "", at: 0, body: null },
  };
}
