import { boxMullerZ } from '../infra/random-utils.js';
import { throwIfAborted, timeoutError } from '../infra/abort.js';

function lognormalJitter(baseMs, sigma = 0.5, random = Math.random) {
  if (sigma <= 0 || baseMs <= 0) return 0;
  const z = boxMullerZ(random);
  return Math.max(0, Math.round(baseMs * (Math.exp(sigma * z) - 1)));
}

function detachAbortListener(entry) {
  if (entry.onAbort) {
    entry.signal.removeEventListener('abort', entry.onAbort);
    entry.onAbort = null;
  }
}

function attachAbortListener(entry, signal, queue, onQueueEmpty) {
  if (!signal) return;
  entry.onAbort = () => {
    if (entry.settled) return;
    entry.settled = true;
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) onQueueEmpty();
    entry.reject(timeoutError());
  };
  signal.addEventListener('abort', entry.onAbort, { once: true });
}

export function createRateLimiter({
  qps,
  burst,
  jitterSigma = 0,
  healthMultiplier = null,
  now = Date.now,
  sleep = null,
  random = Math.random,
} = {}) {
  if (!Number.isFinite(qps) || qps < 0 || (qps > 0 && qps < 0.01)) {
    throw new TypeError('qps must be 0 or at least 0.01');
  }
  if (qps === 0) {
    return {
      async acquire(_label, { signal } = {}) {
        throwIfAborted(signal);
        await Promise.resolve();
        throwIfAborted(signal);
        return { waitMs: 0 };
      },
      _reset() {},
    };
  }
  if (!Number.isInteger(burst) || burst <= 0) {
    throw new TypeError('burst must be a positive integer');
  }

  let tokens = burst;
  let lastRefill = now();
  const queue = [];
  let draining = false;
  let drainEpoch = 0;
  let cancelPendingSleep = null;

  function refill() {
    const current = now();
    const elapsed = (current - lastRefill) / 1000;
    tokens = Math.min(burst, tokens + elapsed * qps);
    lastRefill = current;
  }

  function cancelWait() {
    const cancel = cancelPendingSleep;
    cancelPendingSleep = null;
    if (cancel) cancel();
  }

  function sleepFor(waitMs) {
    if (typeof sleep === 'function') return sleep(waitMs);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cancelPendingSleep = null;
        resolve();
      }, waitMs);
      cancelPendingSleep = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async function drain() {
    if (draining) return;
    draining = true;
    const epoch = drainEpoch;
    while (queue.length > 0 && epoch === drainEpoch) {
      refill();
      if (tokens >= 1) {
        const next = queue.shift();
        if (next.settled) continue;
        tokens -= 1;
        next.settled = true;
        detachAbortListener(next);
        next.resolve({ waitMs: now() - next.enqueuedAt });
        continue;
      }
      const effectiveQps = qps * (healthMultiplier?.() ?? 1);
      const safeQps = Math.max(effectiveQps, 0.01);
      const baseWaitMs = Math.ceil((1 - tokens) / safeQps * 1000);
      const jitter = jitterSigma > 0 ? lognormalJitter(baseWaitMs, jitterSigma, random) : 0;
      await sleepFor(baseWaitMs + jitter);
      if (epoch !== drainEpoch) return;
      refill();
    }
    if (epoch === drainEpoch) {
      draining = false;
    }
  }

  return {
    acquire(label, { signal } = {}) {
      if (signal?.aborted) return Promise.reject(timeoutError());
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, label, enqueuedAt: now(), signal, onAbort: null, settled: false };
        attachAbortListener(entry, signal, queue, cancelWait);
        queue.push(entry);
        drain();
      });
    },
    _reset() {
      drainEpoch += 1;
      cancelWait();
      for (const entry of queue) {
        detachAbortListener(entry);
      }
      tokens = burst;
      lastRefill = now();
      queue.length = 0;
      draining = false;
    },
  };
}
