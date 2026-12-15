import { PddCliError, ExitCodes } from '../infra/errors.js';
import { resolveTargetPage } from './mall-context.js';
import { requireMallId } from './mall-id.js';
import { currentLiveMall, rethrowIfMallReadAborted } from './mall-reader.js';

const SINGLE_MALL_SWITCH_HINT =
  'PDD 商家网页版单会话仅绑定单个店铺，请通过多账号切换（--account <slug>、pdd accounts use <slug> 或 pdd login）';

export async function switchTo(target, mallId, { strict, signal, timeoutMs, pageApiDiscovery } = {}) {
  const page = resolveTargetPage(target);
  const validatedId = requireMallId(mallId, { strict });
  const readOpts = { signal, timeoutMs, pageApiDiscovery };

  const before = await currentLiveMall(page, readOpts).catch((err) => {
    rethrowIfMallReadAborted(err, signal);
    return null;
  });
  if (before && before.id === validatedId) return before;

  const message = before?.id
    ? `当前会话已绑定店铺 ${before.id}，无法在浏览器会话内切换到店铺 ${validatedId}`
    : '拼多多商家网页版不支持在当前会话内切换店铺（未找到店铺切换入口）';
  throw new PddCliError({
    code: 'E_MALL_SWITCH_NO_UI',
    message,
    hint: SINGLE_MALL_SWITCH_HINT,
    exitCode: ExitCodes.GENERAL,
  });
}
