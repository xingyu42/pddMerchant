import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { simulateHumanBrowsing } from '../behavior-simulator.js';
import { detectPageRisk } from './risk-detector.js';
import { evaluateInMainWorld } from '../browser.js';

const KNOWN_SPEC_DIMS = new Set([
  '颜色分类', '颜色', '主要颜色', '花色', '色系',
  '尺码', '尺寸', '大小', '身高', '码数', '参考分类',
  '规格', '款式', '型号', '版本',
  '口味', '容量', '重量', '包装', '数量',
  '套餐', '套餐类型',
  '适用季节', '材质', '风格',
]);

const NOISE_RE = /^[¥￥]|已售|库存|^请选择|^\d+\.\d+$/;

export function parseSkuText(text) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const dims = [];
  let current = null;

  for (const line of lines) {
    if (KNOWN_SPEC_DIMS.has(line)) {
      current = { name: line, values: [] };
      dims.push(current);
    } else if (current && !NOISE_RE.test(line)) {
      current.values.push(line);
    }
  }
  return dims.filter((dim) => dim.values.length > 0);
}

const PRODUCT_IMAGE_RE = /mms-(?:material-img|material-image|goods-image)/;

// 轮播图与详情图共用同一 CDN 前缀（mms-material-img 为旧版，现网是 mms-goods-image），
// 靠前缀无法区分，改为按「商品详情」分界线切分：线上方属于轮播区，下方属于详情区。
export function splitProductImages({ images = [], detailTop = null } = {}) {
  const seen = new Set();
  const toUrl = (raw) => {
    if (typeof raw !== 'string') return null;
    const token = raw.trim();
    if (!token || token.startsWith('data:')) return null;
    const absolute = token.startsWith('//') ? `https:${token}` : token;
    if (!/^https?:\/\//i.test(absolute)) return null;
    const clean = absolute.split('?')[0].split('#')[0];
    if (!PRODUCT_IMAGE_RE.test(clean) || seen.has(clean)) return null;
    seen.add(clean);
    return clean;
  };

  const carousel = [];
  const detailImgs = [];
  for (const image of images) {
    const url = toUrl(image?.url);
    if (!url) continue;
    const aboveDetail = Number.isFinite(detailTop) && Number.isFinite(image?.top)
      ? image.top < detailTop
      : !image?.lazy;
    (aboveDetail ? carousel : detailImgs).push(url);
  }
  return { carousel, detailImgs };
}

// Consumer-side scraping maps captcha/slider/risk-modal to E_RATE_LIMIT so callers
// treat upstream H5 throttling uniformly; merchant-side assertNoRiskControl uses
// E_CAPTCHA_DOM / E_RISK_CONTROL.
function riskToError(signal) {
  const map = {
    'login-redirect': { code: 'E_AUTH_EXPIRED', exit: ExitCodes.AUTH },
    captcha: { code: 'E_RATE_LIMIT', exit: ExitCodes.RATE_LIMIT },
    slider: { code: 'E_RATE_LIMIT', exit: ExitCodes.RATE_LIMIT },
    'risk-modal': { code: 'E_RATE_LIMIT', exit: ExitCodes.RATE_LIMIT },
  };
  const m = map[signal.type] ?? { code: 'E_RATE_LIMIT', exit: ExitCodes.RATE_LIMIT };
  return new PddCliError({
    code: m.code,
    message: `源商品爬取风控拦截: ${signal.type} (phase: ${signal.phase})`,
    detail: signal,
    exitCode: m.exit,
  });
}

function extractPageData(nodeGoodsId) {
  // Keep limits in sync with src/services/goods-publish/source-normalizer.js.
  const MAX_SKU_DIMENSIONS = 10;
  const MAX_VALUES_PER_DIMENSION = 200;
  const MAX_SOURCE_SKUS = 500;
  const MAX_SOURCE_PROPERTIES = 100;
  const MAX_VALUES_PER_PROPERTY = 20;
  const MAX_FLAT_OPTIONS = MAX_SKU_DIMENSIONS * MAX_VALUES_PER_DIMENSION;
  const limitIssues = new Set();

  function unwrapObservable(value) {
    // MobX 包装通常只有一层；多层循环属于过度假设。
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const isObservableValue = Object.hasOwn(value, 'value')
      && (Object.hasOwn(value, 'observers')
        || Object.hasOwn(value, 'enhancer')
        || Object.hasOwn(value, 'diffValue'));
    return isObservableValue ? value.value : value;
  }

  function readValue(record, keys) {
    if (!record || typeof record !== 'object') return undefined;
    for (const key of keys) {
      if (record[key] !== undefined) return unwrapObservable(record[key]);
    }
    return undefined;
  }

  function toList(value, maxItems = MAX_SOURCE_SKUS) {
    const unwrapped = unwrapObservable(value);
    const cap = maxItems + 1;
    if (Array.isArray(unwrapped)) {
      return unwrapped.length > cap ? unwrapped.slice(0, cap) : unwrapped;
    }
    if (unwrapped && typeof unwrapped !== 'string'
      && typeof unwrapped[Symbol.iterator] === 'function') {
      try {
        const items = [];
        for (const item of unwrapped) {
          items.push(item);
          if (items.length >= cap) break;
        }
        return items;
      } catch {
        return [];
      }
    }
    return [];
  }

  function readId(record, keys) {
    const raw = readValue(record, keys);
    if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : undefined;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed || undefined;
    }
    return undefined;
  }

  function projectDimensionValue(rawValue) {
    if (typeof rawValue === 'string' || typeof rawValue === 'number') {
      return { id: rawValue, text: rawValue };
    }
    if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) return null;
    return {
      id: readValue(rawValue, ['id', 'valueId', 'value_id', 'specValueId', 'spec_value_id', 'specValueID']),
      text: readValue(rawValue, [
        'text', 'name', 'value', 'label', 'spec_value', 'specValue', 'value_name',
      ]),
    };
  }

  function projectSpec(rawSpec) {
    if (!rawSpec || typeof rawSpec !== 'object') return null;
    const name = readValue(rawSpec, ['name', 'key', 'specName', 'spec_name', 'specKey', 'spec_key']);
    const value = readValue(rawSpec, [
      'text', 'value', 'label', 'specValue', 'spec_value', 'value_name',
    ]);
    if (!name || !value) return null;
    const specKeyId = readId(rawSpec, [
      'specKeyId', 'spec_key_id', 'specKeyID', 'keyId', 'key_id', 'parentSpecId', 'parent_spec_id',
    ]);
    const specValueId = readId(rawSpec, [
      'specValueId', 'spec_value_id', 'specValueID', 'valueId', 'value_id', 'id',
    ]);
    const projected = { name, text: value };
    if (specKeyId) projected.specKeyId = specKeyId;
    if (specValueId) projected.specValueId = specValueId;
    return projected;
  }

  function parseSkuSpecList(rawValue) {
    const rawItems = toList(rawValue, MAX_SKU_DIMENSIONS);
    return {
      overflow: rawItems.length > MAX_SKU_DIMENSIONS,
      specs: rawItems.map(projectSpec).filter(Boolean),
    };
  }

  function parseSku(rawSku) {
    const specsList = parseSkuSpecList(readValue(rawSku, ['specs']));
    const propertiesList = parseSkuSpecList(readValue(rawSku, ['properties']));
    return {
      sku: {
        skuID: readValue(rawSku, ['skuID', 'skuId']),
        groupPrice: readValue(rawSku, ['groupPrice', 'group_price']),
        normalPrice: readValue(rawSku, ['normalPrice', 'normal_price']),
        quantity: readValue(rawSku, ['quantity', 'stock', 'inventory']),
        thumbUrl: readValue(rawSku, ['thumbUrl', 'thumb_url']),
        specValues: readValue(rawSku, ['specValues', 'spec_values']),
        specs: specsList.specs.length > 0 ? specsList.specs : null,
        properties: propertiesList.specs.length > 0 ? propertiesList.specs : null,
      },
      activeSpecs: specsList.specs.length > 0 ? specsList.specs : propertiesList.specs,
      specOverflow: specsList.overflow || propertiesList.overflow,
    };
  }

  function collectSkuSpecIdIndex(parsedSkus) {
    const valuesByDim = new Map();
    const keyIdsByDim = new Map();
    const valueIdsByDim = new Map();
    const boundedSkus = parsedSkus.length > MAX_SOURCE_SKUS
      ? parsedSkus.slice(0, MAX_SOURCE_SKUS)
      : parsedSkus;
    for (const parsedSku of boundedSkus) {
      if (parsedSku.specOverflow) limitIssues.add('sku_dimension_limit_exceeded');
      for (const spec of parsedSku.activeSpecs) {
        const name = String(spec.name);
        const text = String(spec.text);
        if (!valuesByDim.has(name)) {
          if (valuesByDim.size > MAX_SKU_DIMENSIONS) {
            limitIssues.add('sku_dimension_limit_exceeded');
            continue;
          }
          valuesByDim.set(name, new Set());
          if (valuesByDim.size > MAX_SKU_DIMENSIONS) limitIssues.add('sku_dimension_limit_exceeded');
        }
        const dimValues = valuesByDim.get(name);
        if (!dimValues.has(text)) {
          if (dimValues.size > MAX_VALUES_PER_DIMENSION) {
            limitIssues.add('sku_dimension_value_limit_exceeded');
            continue;
          }
          dimValues.add(text);
          if (dimValues.size > MAX_VALUES_PER_DIMENSION) {
            limitIssues.add('sku_dimension_value_limit_exceeded');
          }
        }
        if (spec.specKeyId) {
          if (!keyIdsByDim.has(name)) keyIdsByDim.set(name, new Set());
          keyIdsByDim.get(name).add(spec.specKeyId);
        }
        if (spec.specValueId) {
          if (!valueIdsByDim.has(name)) valueIdsByDim.set(name, new Map());
          const byText = valueIdsByDim.get(name);
          if (!byText.has(text)) byText.set(text, new Set());
          byText.get(text).add(spec.specValueId);
        }
      }
    }
    return { valuesByDim, keyIdsByDim, valueIdsByDim };
  }

  function enrichDimensionsWithSkuSpecIds(dimensions, parsedSkus) {
    if (!Array.isArray(dimensions) || dimensions.length === 0 || !Array.isArray(parsedSkus) || parsedSkus.length === 0) {
      return dimensions;
    }
    const { keyIdsByDim, valueIdsByDim } = collectSkuSpecIdIndex(parsedSkus);
    return dimensions.map((dimension) => {
      const name = String(dimension.name);
      const keyIds = keyIdsByDim.get(name);
      const specKeyId = dimension.specKeyId ?? (keyIds && keyIds.size === 1 ? [...keyIds][0] : undefined);
      const byText = valueIdsByDim.get(name);
      const values = dimension.values.map((value) => {
        const text = String(value.text);
        const hasDistinctId = value.id != null && String(value.id).trim() !== '' && String(value.id) !== text;
        if (hasDistinctId) return value;
        const ids = byText?.get(text);
        const enrichedId = ids && ids.size === 1 ? [...ids][0] : value.id;
        return { ...value, id: enrichedId };
      });
      return specKeyId ? { name: dimension.name, specKeyId, values } : { name: dimension.name, values };
    });
  }

  function dimensionsFromSkus(parsedSkus) {
    const { valuesByDim, keyIdsByDim, valueIdsByDim } = collectSkuSpecIdIndex(parsedSkus);
    return [...valuesByDim.entries()].map(([name, values]) => {
      const keyIds = keyIdsByDim.get(name);
      const specKeyId = keyIds && keyIds.size === 1 ? [...keyIds][0] : undefined;
      const byText = valueIdsByDim.get(name);
      const projectedValues = [...values].map((text) => {
        const ids = byText?.get(text);
        const id = ids && ids.size === 1 ? [...ids][0] : text;
        return { id, text };
      });
      return specKeyId ? { name, specKeyId, values: projectedValues } : { name, values: projectedValues };
    });
  }

  function projectDimensions(goods, parsedSkus) {
    const candidates = [
      readValue(goods, ['skuDimensions']),
      readValue(goods, ['sku_dimensions']),
      readValue(goods, ['skuProperty']),
      readValue(goods, ['newOptions']),
      readValue(goods, ['options']),
    ];
    for (const candidate of candidates) {
      const rawDimensions = toList(candidate, MAX_FLAT_OPTIONS);
      if (rawDimensions.length === 0) continue;
      const candidateLimitIssues = new Set();
      const nested = [];
      for (const rawDimension of rawDimensions.slice(0, MAX_SKU_DIMENSIONS + 1)) {
        if (!rawDimension || typeof rawDimension !== 'object' || Array.isArray(rawDimension)) continue;
        const rawValues = toList(readValue(rawDimension, [
          'values', 'options', 'children', 'valueList', 'value_list', 'specValues', 'spec_values',
        ]), MAX_VALUES_PER_DIMENSION);
        if (rawValues.length > MAX_VALUES_PER_DIMENSION) {
          candidateLimitIssues.add('sku_dimension_value_limit_exceeded');
        }
        const specKeyId = readId(rawDimension, [
          'specKeyId', 'spec_key_id', 'specKeyID', 'keyId', 'key_id', 'parentSpecId', 'parent_spec_id', 'specId', 'spec_id', 'id',
        ]);
        const values = rawValues.map(projectDimensionValue).filter((value) => value?.text);
        const name = readValue(rawDimension, [
          'name', 'key', 'specName', 'spec_name', 'specKey', 'spec_key',
        ]);
        if (!name || values.length === 0) continue;
        nested.push(specKeyId ? { name, specKeyId, values } : { name, values });
      }
      if (nested.length > 0) {
        if (rawDimensions.length > MAX_SKU_DIMENSIONS) {
          candidateLimitIssues.add('sku_dimension_limit_exceeded');
        }
        for (const issue of candidateLimitIssues) limitIssues.add(issue);
        return enrichDimensionsWithSkuSpecIds(nested, parsedSkus);
      }

      const grouped = new Map();
      const groupedKeyIds = new Map();
      const groupedLimitIssues = new Set();
      if (rawDimensions.length > MAX_FLAT_OPTIONS) {
        groupedLimitIssues.add('sku_dimension_value_limit_exceeded');
      }
      for (const rawOption of rawDimensions) {
        if (!rawOption || typeof rawOption !== 'object' || Array.isArray(rawOption)) continue;
        const name = readValue(rawOption, [
          'name', 'key', 'specName', 'spec_name', 'specKey', 'spec_key',
        ]);
        const value = projectDimensionValue(rawOption);
        if (!name || !value?.text) continue;
        const dimName = String(name);
        if (!grouped.has(dimName)) {
          if (grouped.size > MAX_SKU_DIMENSIONS) {
            groupedLimitIssues.add('sku_dimension_limit_exceeded');
            continue;
          }
          grouped.set(dimName, []);
          if (grouped.size > MAX_SKU_DIMENSIONS) {
            groupedLimitIssues.add('sku_dimension_limit_exceeded');
          }
        }
        const values = grouped.get(dimName);
        if (values.length > MAX_VALUES_PER_DIMENSION) {
          groupedLimitIssues.add('sku_dimension_value_limit_exceeded');
          continue;
        }
        values.push(value);
        if (values.length > MAX_VALUES_PER_DIMENSION) {
          groupedLimitIssues.add('sku_dimension_value_limit_exceeded');
        }
        const specKeyId = readId(rawOption, [
          'specKeyId', 'spec_key_id', 'specKeyID', 'keyId', 'key_id', 'parentSpecId', 'parent_spec_id',
        ]);
        if (specKeyId) {
          if (!groupedKeyIds.has(dimName)) groupedKeyIds.set(dimName, new Set());
          groupedKeyIds.get(dimName).add(specKeyId);
        }
      }
      if (grouped.size > 0) {
        for (const issue of groupedLimitIssues) limitIssues.add(issue);
        const flatDimensions = [...grouped.entries()].map(([name, values]) => {
          const keyIds = groupedKeyIds.get(name);
          const specKeyId = keyIds && keyIds.size === 1 ? [...keyIds][0] : undefined;
          return specKeyId ? { name, specKeyId, values } : { name, values };
        });
        return enrichDimensionsWithSkuSpecIds(flatDimensions, parsedSkus);
      }
    }
    return dimensionsFromSkus(parsedSkus);
  }

  function projectGoodsProperties(goods) {
    const rawProperties = toList(readValue(goods, [
      'goodsProperty', 'goods_property', 'goodsProperties', 'goods_properties',
    ]), MAX_SOURCE_PROPERTIES).slice(0, MAX_SOURCE_PROPERTIES);
    return rawProperties.map((rawProperty) => {
      if (!rawProperty || typeof rawProperty !== 'object' || Array.isArray(rawProperty)) return null;
      return {
        name: readValue(rawProperty, ['name', 'key', 'propertyName', 'property_name']),
        values: toList(readValue(rawProperty, ['values', 'valueList', 'value_list']), MAX_VALUES_PER_PROPERTY).slice(0, MAX_VALUES_PER_PROPERTY),
        refPid: readValue(rawProperty, ['refPid', 'ref_pid']),
        referenceId: readValue(rawProperty, ['referenceId', 'reference_id']),
      };
    }).filter((property) => property?.name && property.values.length > 0);
  }

  function pushReactRoot(roots, element) {
    if (!element) return;
    for (const key of Object.getOwnPropertyNames(element)) {
      if (!key.startsWith('__reactFiber')
        && !key.startsWith('__reactContainer')
        && !key.startsWith('__reactInternalInstance')) continue;
      const root = element[key];
      if (root && typeof root === 'object') roots.push(root);
      break;
    }
  }

  function collectRuntimeRoots() {
    const roots = [];
    if (globalThis.rawData && typeof globalThis.rawData === 'object') roots.push(globalThis.rawData);
    for (const id of ['main', 'app', 'root']) {
      pushReactRoot(roots, document.getElementById(id));
    }
    if (roots.length > 1) return roots;

    let scannedElements = 0;
    for (const element of document.querySelectorAll('*')) {
      scannedElements += 1;
      if (scannedElements > 3000 || roots.length >= 50) break;
      pushReactRoot(roots, element);
    }
    return roots;
  }

  function findDecodedGoods(roots, targetGoodsId) {
    const queue = roots.map((value) => ({ value, depth: 0 }));
    const seen = new WeakSet();
    const looseSkus = new Map();
    let visited = 0;
    let fallback = null;
    let bestGoods = null;
    let bestSkuCount = 0;
    while (queue.length > 0 && visited < 8000) {
      const current = queue.shift();
      const value = current?.value;
      if (!value || typeof value !== 'object') continue;
      if (seen.has(value)) continue;
      seen.add(value);
      visited += 1;
      const candidateGoodsId = readValue(value, ['goodsID', 'goodsId', 'goods_id']);
      if (String(candidateGoodsId ?? '') === String(targetGoodsId)) {
        const candidateSkus = toList(readValue(value, ['skus']), MAX_SOURCE_SKUS);
        if (candidateSkus.length > bestSkuCount) {
          bestGoods = value;
          bestSkuCount = candidateSkus.length;
        }
        const skuId = readValue(value, ['skuID', 'skuId']);
        if (skuId != null && readValue(value, ['groupPrice', 'group_price']) != null) {
          const skuKey = String(skuId);
          if (looseSkus.size <= MAX_SOURCE_SKUS || looseSkus.has(skuKey)) {
            looseSkus.set(skuKey, value);
          }
        }
        fallback ??= value;
      }
      if (current.depth >= 10) continue;
      const descriptors = Object.getOwnPropertyDescriptors(value);
      let childCount = 0;
      for (const descriptor of Object.values(descriptors)) {
        const child = descriptor?.value;
        if (child && typeof child === 'object') queue.push({ value: child, depth: current.depth + 1 });
        childCount += 1;
        if (childCount >= 120) break;
      }
    }
    return { goods: bestGoods ?? fallback, looseSkus: [...looseSkus.values()], visited };
  }

  const runtimeRoots = collectRuntimeRoots();
  const decodedSearch = findDecodedGoods(runtimeRoots, nodeGoodsId);
  const decodedGoodsCandidate = decodedSearch.goods;
  const decodedGoodsId = readValue(decodedGoodsCandidate, ['goodsID', 'goodsId', 'goods_id']);
  const decodedGoods = String(decodedGoodsId ?? '') === String(nodeGoodsId)
    ? decodedGoodsCandidate
    : null;
  const goodsSkus = toList(readValue(decodedGoods, ['skus']), MAX_SOURCE_SKUS);
  const rawSkuQuality = (parsedCandidateSkus) => parsedCandidateSkus.reduce((score, { sku }) => {
    const specCount = (sku.specs?.length ?? 0) + (sku.properties?.length ?? 0);
    const hasPrice = Number(sku.groupPrice) > 0 ? 1 : 0;
    const hasStock = Number.isSafeInteger(Number(sku.quantity)) ? 1 : 0;
    return score + (specCount * 100) + (hasPrice * 10) + hasStock;
  }, 0);
  const looseSkusCoverParent = goodsSkus.length > 0
    && decodedSearch.looseSkus.length === goodsSkus.length;
  const parsedGoodsSkus = goodsSkus.map(parseSku);
  const parsedLooseSkus = looseSkusCoverParent ? decodedSearch.looseSkus.map(parseSku) : [];
  const parsedSkus = looseSkusCoverParent
    && rawSkuQuality(parsedLooseSkus) > rawSkuQuality(parsedGoodsSkus)
    ? parsedLooseSkus
    : parsedGoodsSkus;
  if (parsedSkus.length > MAX_SOURCE_SKUS) limitIssues.add('source_sku_limit_exceeded');

  function extractFromFiber() {
    const roots = [document.getElementById('main'), document.getElementById('app'), document.getElementById('root')];
    for (const el of roots) {
      if (!el) continue;
      const fiberKey = Object.keys(el).find((k) =>
        k.startsWith('__reactFiber') || k.startsWith('__reactContainer') || k.startsWith('__reactInternalInstance'),
      );
      if (!fiberKey) continue;
      const paths = [
        el[fiberKey]?.child?.memoizedProps,
        el[fiberKey]?.memoizedProps,
        el[fiberKey]?.child?.child?.memoizedProps,
        el[fiberKey]?.pendingProps,
      ];
      for (const props of paths) {
        if (!props) continue;
        try {
          const str = JSON.stringify(props);
          if (str.includes('goodsName') || str.includes('catID')) return str;
        } catch { /* circular ref */ }
      }
    }
    return '';
  }

  const fiberStr = extractFromFiber();
  const get = (key) =>
    fiberStr.match(new RegExp(`"${key}":\\s*(\\d+\\.?\\d*|"[^"]*")`))?.[1]?.replace(/"/g, '') || null;

  const body = document.body.innerText;
  const title = document.querySelector('title')?.textContent || '';
  const detailIdx = body.indexOf('商品详情');

  function findDetailTop() {
    const nodes = Array.from(document.querySelectorAll('div,span,h1,h2,h3,h4,p,section')).slice(0, 4000);
    for (const el of nodes) {
      if (el.textContent?.trim() !== '商品详情') continue;
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) return Math.round(rect.top + window.scrollY);
    }
    return null;
  }

  const fiberName = readValue(decodedGoods, ['goodsName', 'goodsDesc']) || get('goodsName') || get('goodsDesc');
  const domTitle = title.replace(/[-–—|].*/g, '').trim();
  const metaTitle = document.querySelector('meta[property="og:title"]')?.content || '';

  return {
    goodsID: decodedGoodsId || get('goodsID') || String(nodeGoodsId),
    goodsName: fiberName || domTitle || metaTitle || '',
    catID: readValue(decodedGoods, ['catID']) ?? get('catID'),
    catID1: readValue(decodedGoods, ['catID1']) ?? get('catID1'),
    catID2: readValue(decodedGoods, ['catID2']) ?? get('catID2'),
    catID3: readValue(decodedGoods, ['catID3']) ?? get('catID3'),
    price: body.match(/[¥￥]\s*\n?\s*(\d+\.?\d*)/)?.[1] || null,
    carousel: [...new Set(
      Array.from(document.querySelectorAll('img[src*="mms-material-img"]'))
        .map((img) => img.src.split('?')[0]),
    )],
    skuText: document.querySelector('[class*="sku"]')?.innerText || '',
    properties: detailIdx > -1 ? body.substring(detailIdx, detailIdx + 500) : '',
    detailImgs: [...new Set(
      Array.from(document.querySelectorAll('img[src*="mms-goods-image"]'))
        .map((img) => img.src.split('?')[0]),
    )],
    _imageCandidates: Array.from(document.images).map((img) => {
      const rect = img.getBoundingClientRect();
      return {
        url: img.currentSrc || img.src || img.getAttribute('data-src') || '',
        lazy: Boolean(img.getAttribute('data-src')) || !img.naturalWidth,
        width: Math.round(img.width || rect.width || 0),
        height: Math.round(img.height || rect.height || 0),
        top: Math.round(rect.top + window.scrollY),
      };
    }),
    _detailTop: findDetailTop(),
    _fiberFound: Boolean(decodedGoods) || fiberStr.length > 0,
    _maskHint: /前往APP查看价格|APP内?查看价格|登录后?查看价格|查看完整价格/i.test(body),
    _url: location.href,
    _title: title,
    _bodyLen: body.length,
    _roots: ['main', 'app', 'root'].filter((id) => document.getElementById(id)).join(',') || 'none',
    _appWall: /打开(拼多多)?APP|在APP(内|中)?(打开|查看)|下载拼多多|立即打开/i.test(body),
    _decodedSkuSource: decodedGoods ? (() => {
      const skuDimensions = projectDimensions(decodedGoods, parsedSkus);
      const skus = parsedSkus.map((entry) => entry.sku);
      const goodsProperties = projectGoodsProperties(decodedGoods);
      return {
        goodsID: decodedGoodsId,
        linePrice: readValue(decodedGoods, ['linePrice', 'line_price']),
        skuDimensions,
        skus,
        goodsProperties,
        visitedObjects: decodedSearch.visited,
        ...(limitIssues.size > 0 ? { limitIssues: [...limitIssues] } : {}),
      };
    })() : null,
  };
}

function enrichProductImages(observation) {
  if (!observation) return observation;
  const split = splitProductImages({
    images: observation._imageCandidates,
    detailTop: observation._detailTop,
  });
  if (split.carousel.length > 0) observation.carousel = split.carousel;
  if (split.detailImgs.length > 0) observation.detailImgs = split.detailImgs;
  return observation;
}

function defaultScoreCandidate(candidate) {
  const source = candidate?._decodedSkuSource ?? candidate;
  const skuCount = Array.isArray(source?.skus) ? source.skus.length : 0;
  return { complete: skuCount > 0, score: skuCount };
}

export async function observeSourceGoodsPage(page, goodsId, {
  simulate = true,
  random = Math.random,
  scoreCandidate = defaultScoreCandidate,
} = {}) {
  const url = `https://mobile.yangkeduo.com/goods.html?goods_id=${goodsId}&refer_page_name=search_result&refer_page_id=10033&refer_page_sn=10033`;

  await Promise.all([
    page.waitForResponse((r) => r.url().includes('oak/integration/render'), { timeout: 15000 }).catch(() => null),
    page.goto(url, { waitUntil: 'domcontentloaded' }),
  ]);

  const navRisk = await detectPageRisk(page, { phase: 'source-navigate' });
  if (navRisk.detected) throw riskToError(navRisk);

  // 页面会把初始化期的完整 SKU 对象精简成展示态；通过导航风控检查后短暂轮询，
  // 只保留规范化质量最高的脱敏投影，不保存完整 React 状态。
  let earlyObservation = null;
  let earlyScore = Number.NEGATIVE_INFINITY;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = await evaluateInMainWorld(page, extractPageData, goodsId);
    const scored = scoreCandidate(candidate);
    if ((scored?.score ?? 0) > earlyScore) {
      earlyObservation = candidate;
      earlyScore = scored?.score ?? 0;
    }
    if (scored?.complete) break;
    await page.waitForTimeout(150);
  }

  await page.waitForSelector('[class*="sku"]', { timeout: 10000 }).catch(() => null);
  if (simulate) {
    await simulateHumanBrowsing(page, {
      moveCount: 2 + Math.floor(random() * 2),
      scrollSegments: 2,
      dwellMs: [800, 2000],
      noClick: true,
      random,
    });
  }

  const warmRisk = await detectPageRisk(page, { phase: 'source-warmup' });
  if (warmRisk.detected) throw riskToError(warmRisk);

  const observation = await evaluateInMainWorld(page, extractPageData, goodsId);
  enrichProductImages(earlyObservation);
  enrichProductImages(observation);
  return { earlyObservation, observation, pageUrl: page.url() };
}
