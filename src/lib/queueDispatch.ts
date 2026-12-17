export function createQueueDispatcher<T extends { dispatchFailed?: boolean }>(
  readQueue: (key: string) => readonly T[] | undefined,
  writeQueue: (key: string, update: (queue: T[] | undefined) => T[]) => void,
  canDispatch?: (key: string, item: T) => boolean,
) {
  const inflight = new Set<string>();

  return async (key: string, send: (item: T) => Promise<boolean>): Promise<void> => {
    const next = readQueue(key)?.[0];
    if (!next || next.dispatchFailed || inflight.has(key) || canDispatch?.(key, next) === false) return;

    inflight.add(key);
    writeQueue(key, (queue) => queue?.slice(1) ?? []);
    let sent = false;
    try {
      await Promise.resolve();
      sent = await send(next);
    } catch {
      sent = false;
    } finally {
      inflight.delete(key);
      if (!sent) {
        writeQueue(key, (queue) => [{ ...next, dispatchFailed: true }, ...(queue ?? [])]);
      }
    }
  };
}
