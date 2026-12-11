export class Revisions {
  revision = Date.now();
  private listeners = new Set<(revision: number | null) => void>();
  closed = false;
  open() {
    if (this.closed) {
      this.closed = false;
      this.revision++;
    }
  }
  bump() {
    if (this.closed) return;
    this.revision++;
    for (const notify of this.listeners) notify(this.revision);
  }
  close() {
    this.closed = true;
    for (const notify of this.listeners) notify(null);
    this.listeners.clear();
  }
  stream(signal: AbortSignal) {
    let dispose = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (s: string) => {
          try {
            controller.enqueue(new TextEncoder().encode(s));
          } catch {
            dispose();
          }
        };
        const notify = (n: number | null) => {
          if (n === null) {
            dispose();
            try {
              controller.close();
            } catch {}
          } else send("data: " + n + "\n\n");
        };
        const heartbeat = setInterval(() => send(": heartbeat\n\n"), 20000);
        const abort = () => notify(null);
        dispose = () => {
          clearInterval(heartbeat);
          this.listeners.delete(notify);
          signal.removeEventListener("abort", abort);
        };
        if (this.closed || signal.aborted) {
          abort();
          return;
        }
        this.listeners.add(notify);
        signal.addEventListener("abort", abort, { once: true });
        notify(this.revision);
      },
      cancel: () => dispose(),
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }
  wait(after: number, timeout: number, signal: AbortSignal): Promise<number> {
    if (after !== this.revision || signal.aborted || this.closed) {
      return Promise.resolve(this.revision);
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.listeners.delete(done);
        signal.removeEventListener("abort", done);
        resolve(this.revision);
      };
      const timer = setTimeout(done, timeout);
      this.listeners.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}
