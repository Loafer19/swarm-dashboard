let listener = null;

export function pushToast(msg) {
  listener?.(msg);
}

export function subscribeToast(fn) {
  listener = fn;
  return () => { if (listener === fn) listener = null; };
}
