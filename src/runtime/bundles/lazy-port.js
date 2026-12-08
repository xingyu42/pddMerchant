export function createLazyAsyncPort(methods, loader) {
  let pending = null;
  const load = () => {
    if (!pending) {
      pending = loader().catch((err) => {
        pending = null;
        throw err;
      });
    }
    return pending;
  };
  const port = {};
  for (const name of methods) {
    port[name] = async (...args) => {
      const target = await load();
      return target[name](...args);
    };
  }
  return Object.freeze(port);
}
