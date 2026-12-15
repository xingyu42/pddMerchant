import { detectLiveMallContext, listMalls } from './mall-reader.js';
import { switchTo } from './mall-writer.js';

/** Create a Live MallPort backed by page-api and browser state detection. */
export function createLiveMallPort() {
  return Object.freeze({
    detectCurrentMall: (target, opts) => detectLiveMallContext(target, opts),
    listMalls: (target) => listMalls(target),
    switchMall: (target, mallId, opts) => switchTo(target, mallId, opts),
  });
}
