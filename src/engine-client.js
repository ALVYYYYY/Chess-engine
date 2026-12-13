import { Worker } from 'node:worker_threads';

// Keep rules/model loading outside the move clock and the main event loop free
// for UCI stop commands and live Lichess clock updates.
export class EngineClient {
  constructor(model) {
    this.worker = new Worker(new URL('./engine-worker.js', import.meta.url), { workerData: { model } });
    this.pending = null;
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.worker.on('message', message => {
      if (message.type === 'ready') this.readyResolve();
      else if (message.type === 'iteration') this.pending?.onIteration?.(message.result);
      else if (message.type === 'result') {
        const pending = this.pending;
        this.pending = null;
        pending?.resolve(message.result);
      } else if (message.type === 'failure') this.fail(new Error(message.error));
    });
    this.worker.on('error', error => this.fail(error));
    this.worker.on('exit', code => {
      if (!this.closed) this.fail(new Error(`Engine worker exited (${code})`));
    });
  }
  fail(error) {
    this.error = error;
    this.readyReject(error);
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
  }
  async search(position, options = {}, onIteration) {
    await this.ready;
    if (this.closed || this.error) throw this.error || new Error('Engine is closed');
    if (this.pending) throw new Error('Engine is already searching');
    const stopSignal = new Int32Array(new SharedArrayBuffer(4));
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject, stopSignal, onIteration };
      this.worker.postMessage({ position, options, stopBuffer: stopSignal.buffer });
    });
  }
  stop() { if (this.pending) Atomics.store(this.pending.stopSignal, 0, 1); }
  async close() {
    this.stop();
    this.closed = true;
    if (this.pending) {
      this.pending.reject(new Error('Engine closed'));
      this.pending = null;
    }
    await this.worker.terminate();
  }
}
