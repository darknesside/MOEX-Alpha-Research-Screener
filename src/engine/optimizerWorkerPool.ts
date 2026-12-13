import { Worker } from 'node:worker_threads';
import type { MarketDataset } from './marketCache.ts';

export type OptimizerWorkerTaskKind = 'SCREEN' | 'WALK_FORWARD' | 'PORTFOLIO_TRAIN' | 'FINAL_TEST';

interface WorkerTask {
  id: number;
  kind: OptimizerWorkerTaskKind;
  payload: unknown;
}

interface WorkerMessage {
  type?: 'ready';
  id?: number;
  result?: unknown;
  error?: string;
}

interface QueuedTask {
  message: WorkerTask;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  ready: boolean;
  failed: boolean;
  current: QueuedTask | null;
}

export class OptimizerWorkerPool {
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: QueuedTask[] = [];
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private readyCount = 0;
  private nextTaskId = 1;
  private closed = false;

  constructor(private readonly dataset: MarketDataset, readonly size: number) {
    if (!Number.isInteger(size) || size < 1 || size > 8) {
      throw new Error('Optimizer worker count must be between 1 and 8.');
    }
    this.readyPromise = new Promise((resolve) => { this.resolveReady = resolve; });
    for (let index = 0; index < size; index++) this.spawnWorker();
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  run<T>(kind: OptimizerWorkerTaskKind, payload: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Optimizer worker pool is closed.'));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        message: { id: this.nextTaskId++, kind, payload },
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.drain();
    });
  }

  private spawnWorker(): void {
    if (this.closed) return;
    const worker = new Worker(new URL('./optimizerWorker.ts', import.meta.url), {
      workerData: { dataset: this.dataset },
      execArgv: process.execArgv,
    });
    const slot: WorkerSlot = { worker, ready: false, failed: false, current: null };
    this.slots.push(slot);

    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'ready') {
        if (!slot.ready) {
          slot.ready = true;
          this.readyCount++;
          if (this.readyCount >= this.size) this.resolveReady();
        }
        this.drain();
        return;
      }
      const current = slot.current;
      if (!current || message.id !== current.message.id) return;
      slot.current = null;
      if (message.error) current.reject(new Error(message.error));
      else current.resolve(message.result);
      this.drain();
    });

    worker.on('error', (error) => this.failSlot(slot, error));
    worker.on('exit', (code) => {
      if (!this.closed && !slot.failed) {
        this.failSlot(slot, new Error(`Optimizer worker exited unexpectedly (code ${code}).`));
      }
    });
  }

  private failSlot(slot: WorkerSlot, error: Error): void {
    if (slot.failed || this.closed) return;
    slot.failed = true;
    const index = this.slots.indexOf(slot);
    if (index >= 0) this.slots.splice(index, 1);
    if (slot.current) {
      slot.current.reject(error);
      slot.current = null;
    }
    void slot.worker.terminate();
    this.spawnWorker();
  }

  private drain(): void {
    if (this.closed || this.queue.length === 0) return;
    for (const slot of this.slots) {
      if (!slot.ready || slot.failed || slot.current) continue;
      const task = this.queue.shift();
      if (!task) break;
      slot.current = task;
      slot.worker.postMessage(task.message);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const error = new Error('Optimizer worker pool closed before task execution.');
    for (const task of this.queue.splice(0)) task.reject(error);
    await Promise.all(this.slots.map((slot) => slot.worker.terminate()));
    this.slots.length = 0;
  }
}
