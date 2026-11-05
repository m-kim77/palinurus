// Dedicated worker that fires timers for the side panel (see timers.ts).
self.onmessage = (e: MessageEvent<{ id: number; ms: number }>) => {
  const { id, ms } = e.data;
  setTimeout(() => self.postMessage(id), ms);
};
