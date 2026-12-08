import { ratioPct } from '../../infra/metrics.js';
import { toFiniteNumber } from '../../infra/units.js';
import { goodsScanQuality, readGoodsId, readSoldQuantity30d, summarizeStockCounts } from '../goods.js';

const STALE_SAMPLE_LIMIT = 10;

function computeStale(goods) {
  const staleList = [];
  for (const item of goods) {
    const sold30d = readSoldQuantity30d(item);
    const quantity = toFiniteNumber(item?.quantity);
    if (sold30d === 0 && quantity !== null && quantity > 0) {
      staleList.push({
        goods_id: readGoodsId(item),
        goods_name: String(item?.goods_name ?? item?.goodsName ?? ''),
        quantity,
      });
    }
  }
  return {
    stale_count: staleList.length,
    stale_sample: staleList.slice(0, STALE_SAMPLE_LIMIT),
  };
}

function stockDetail(goods) {
  const total = goods.length;
  const counts = summarizeStockCounts(goods);
  const { out_of_stock_count: outOfStock, low_stock_count: lowStock } = counts;
  const missing = outOfStock === null || lowStock === null;
  return {
    total,
    ...counts,
    out_of_stock_rate_pct: ratioPct(outOfStock, total),
    low_or_out_rate_pct: missing ? null : ratioPct(outOfStock + lowStock, total),
  };
}

export function summarizeInventory(input = {}) {
  const { goods, goodsTotal } = input;
  const dataQuality = goodsScanQuality(input);
  if (!Array.isArray(goods)) {
    return { status: 'partial', issues: ['无商品数据'], hints: ['执行 pdd goods list'], detail: { data_quality: dataQuality } };
  }
  const hints = [];
  const detail = { data_quality: dataQuality, ...stockDetail(goods) };
  if (Number.isFinite(goodsTotal) && goodsTotal > goods.length) {
    detail.reported_total = goodsTotal;
    hints.push(`当前仅分析前 ${goods.length} 件商品（共 ${goodsTotal} 件），统计可能不完整`);
  }
  if (!dataQuality.goods_complete) hints.push('商品扫描不完整，库存统计仅代表已采样本');
  if (!dataQuality.sales_complete) {
    detail.stale_count = null;
    detail.stale_sample = null;
    hints.push('部分商品近 30 天销量字段缺失，已跳过零销量统计');
  } else {
    Object.assign(detail, computeStale(goods));
  }

  return {
    status: dataQuality.goods_complete && dataQuality.sales_complete ? 'full' : 'partial',
    issues: [],
    hints,
    detail,
  };
}
