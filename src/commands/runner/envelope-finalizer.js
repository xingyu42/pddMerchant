import { emit as defaultEmit, buildEnvelope } from '../../infra/output.js';
import { ExitCodes, errorToEnvelope } from '../../infra/errors.js';
import { accountMetaForEnvelope } from '../../infra/account-resolver.js';
import { resolveCommandName, resolveNoColor } from './envelope-kernel.js';

function normalizeRunResult(result) {
  if (result == null) return { data: null };
  if (typeof result !== 'object' || Array.isArray(result)) return { data: result };

  const hasReservedShape = 'data' in result || 'meta' in result || 'warnings' in result;
  if (hasReservedShape) {
    return {
      ok: result.ok,
      data: result.data ?? null,
      error: result.error,
      meta: result.meta,
      warnings: result.warnings,
    };
  }
  return { data: result };
}

function nowMs(runtime) {
  return runtime.clock?.now ? runtime.clock.now() : Date.now();
}

export function rawDebugOptions(runtime) {
  return {
    debugRaw: Boolean(runtime.env?.debugRaw),
    onRawDebug: typeof runtime.outputSink?.writeDebugRaw === 'function'
      ? (entry) => runtime.outputSink.writeDebugRaw(entry)
      : undefined,
  };
}

export function emitEnvelope(envelope, runtime, renderer) {
  const emitFn = runtime.outputSink?.emit ?? defaultEmit;
  emitFn(envelope, {
    json: Boolean(runtime.opts?.json),
    noColor: resolveNoColor(runtime.opts),
    renderer,
  });
  return envelope;
}

function emitOnce(envelope, runtime, renderer) {
  if (runtime.emitResult) {
    emitEnvelope(envelope, runtime, renderer);
  }
  return envelope;
}

export function finalizeSuccess(spec, runtime, result) {
  const { ok, data, error, meta: extraMeta, warnings: resultWarnings } = normalizeRunResult(result);
  const commandName = resolveCommandName(spec, runtime.opts);
  const envelope = buildEnvelope({
    ok: ok === undefined ? true : Boolean(ok),
    command: commandName,
    data,
    ...(error !== undefined ? { error } : {}),
    meta: {
      latency_ms: Math.max(0, nowMs(runtime) - runtime.startedAt),
      warnings: [...runtime.warnings, ...(resultWarnings ?? [])],
      correlation_id: runtime.correlationId,
      exit_code: ExitCodes.OK,
      ...accountMetaForEnvelope(runtime.accountCtx),
      ...extraMeta,
    },
  }, rawDebugOptions(runtime));
  return emitOnce(envelope, runtime, spec.render);
}

export function finalizeError(spec, runtime, err) {
  const commandName = resolveCommandName(spec, runtime.opts);
  const xhrCount = Number.isSafeInteger(err?.xhrCount) && err.xhrCount >= 0 ? err.xhrCount : undefined;
  const envelope = errorToEnvelope(commandName, err, {
    latency_ms: Math.max(0, nowMs(runtime) - runtime.startedAt),
    warnings: runtime.warnings,
    correlation_id: runtime.correlationId,
    ...(xhrCount !== undefined ? { xhr_count: xhrCount } : {}),
  });
  return emitOnce(envelope, runtime);
}
