import { PddCliError, ExitCodes } from './errors.js';

function anySignal(signals) {
  const filtered = signals.filter(Boolean);
  const noop = () => {};
  if (filtered.length === 0) return { signal: null, dispose: noop };
  if (filtered.length === 1) return { signal: filtered[0], dispose: noop };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any(filtered), dispose: noop };
  const controller = new AbortController();
  const listeners = [];
  const dispose = () => {
    for (const [source, listener] of listeners) source.removeEventListener('abort', listener);
  };
  for (const source of filtered) {
    if (source.aborted) { controller.abort(source.reason); dispose(); break; }
    const listener = () => { controller.abort(source.reason); dispose(); };
    listeners.push([source, listener]);
    source.addEventListener('abort', listener, { once: true });
  }
  return { signal: controller.signal, dispose };
}

export function armDeadline(opts, parentSignal, startedAt, clock) {
  const now = clock?.now ?? (() => Date.now());
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : null;
  const abortController = timeoutMs ? new AbortController() : null;
  let deadlineTimer = null;
  let deadlineAt = timeoutMs ? startedAt + timeoutMs : null;
  let remaining = null;
  const arm = () => { deadlineTimer = setTimeout(() => abortController.abort(), Math.max(0, deadlineAt - now())); };
  if (timeoutMs) arm();
  const { signal, dispose } = anySignal([parentSignal, abortController?.signal]);
  return {
    signal,
    get deadlineAt() { return deadlineAt; },
    pause() {
      if (!timeoutMs || remaining !== null) return;
      throwIfAborted(signal);
      remaining = Math.max(0, deadlineAt - now());
      if (remaining === 0) throw timeoutError();
      clearTimeout(deadlineTimer);
      deadlineAt = null;
    },
    resume() {
      if (!timeoutMs || remaining === null) return;
      deadlineAt = now() + remaining;
      remaining = null;
      arm();
    },
    dispose() { clearTimeout(deadlineTimer); dispose(); },
  };
}

export function timeoutError(message) {
  return new PddCliError({
    code: 'E_TIMEOUT',
    message: message ?? '命令超时',
    exitCode: ExitCodes.NETWORK,
  });
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw timeoutError();
}

export function remainingMs(ctx) {
  if (!ctx?.deadlineAt) return Infinity;
  const now = ctx?.clock?.now ?? (() => Date.now());
  return Math.max(0, ctx.deadlineAt - now());
}

// 单步超时预算：不超过 capMs，也不越过 ctx.deadlineAt；至少 1ms 以便下游计时器正常触发。
export function budgetMs(ctx, capMs = Infinity) {
  return Math.max(1, Math.min(capMs, remainingMs(ctx)));
}

export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(timeoutError());
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(timeoutError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function settleAll(promises) {
  const outcomes = await Promise.allSettled(promises);
  const failed = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failed) throw failed.reason;
  return outcomes.map((outcome) => outcome.value);
}

export async function mapBounded(items, concurrency, worker, signal) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError('mapBounded: concurrency must be a positive integer');
  }
  throwIfAborted(signal);
  const list = Array.isArray(items) ? items : Array.from(items ?? []);
  if (list.length === 0) return [];
  const results = new Array(list.length);
  let nextIndex = 0;
  let failed = false;
  const runWorker = async () => {
    while (!failed) {
      throwIfAborted(signal);
      const index = nextIndex;
      if (index >= list.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(list[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await settleAll(Array.from({ length: Math.min(concurrency, list.length) }, () => runWorker()));
  return results;
}
