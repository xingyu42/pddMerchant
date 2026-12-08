const LAZY_COMMAND_MARKER = Symbol('pdd.lazyCommand');

export function lazyCommand(load) {
  let cached = null;
  const loader = async () => {
    if (!cached) cached = Promise.resolve(load());
    return cached;
  };
  Object.defineProperty(loader, LAZY_COMMAND_MARKER, { value: true });
  return loader;
}

export async function resolveCommandHandler(handlerOrLoader) {
  if (typeof handlerOrLoader !== 'function') return null;
  if (handlerOrLoader[LAZY_COMMAND_MARKER]) return handlerOrLoader();
  return handlerOrLoader;
}
