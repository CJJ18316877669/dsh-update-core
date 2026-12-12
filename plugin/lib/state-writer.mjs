/**
 * Serialises all writes to one result file and stores a snapshot at enqueue
 * time. Direct, overlapping writeFile calls can expose truncated JSON or let
 * an older progress update overwrite a newer terminal state.
 */
export class SerialJsonWriter {
  #queue = Promise.resolve();
  #lastError = null;

  constructor(file, writeJson, options = {}) {
    this.file = file;
    this.writeJson = writeJson;
    this.onError = options.onError || (() => {});
  }

  write(value) {
    // A snapshot freezes the value so a later mutation cannot change what was
    // queued. Cloning can throw synchronously (undefined, cycles), which would
    // escape the promise chain, so it is folded into the queue instead.
    let snapshot;
    try {
      snapshot = JSON.parse(JSON.stringify(value));
    } catch (error) {
      this.#lastError = error;
      return this.#queue;
    }
    const operation = this.#queue.then(() => this.writeJson(this.file, snapshot));
    this.#queue = operation.catch((error) => {
      this.#lastError = error;
      // A failing log sink must never poison the write chain: if onError throws,
      // every later write would be skipped and state changes would vanish.
      try { this.onError(error); } catch { /* logging must not break the queue */ }
    });
    return this.#queue;
  }

  async flush() {
    await this.#queue;
    // The error is kept rather than consumed: two concurrent flushes must both
    // observe the failure, otherwise one of them reports success for a write that
    // never landed.
    if (this.#lastError) throw this.#lastError;
  }
}
