import { createSyntheticPublishProperty, createSyntheticPublishSource } from '../fixtures/test-data.js';

const DEFAULT_GOODS_PROPERTIES = [{ name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' }];

export function createMemorySourceCache(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries).map(([k, v]) => [String(k), structuredClone(v)]));
  const calls = { read: [], write: [], remove: [] };
  const faults = { read: null, write: null, remove: null };
  return {
    calls,
    faults,
    async read(goodsId) {
      calls.read.push(String(goodsId));
      if (faults.read) throw faults.read;
      const entry = store.get(String(goodsId));
      return entry ? structuredClone(entry) : null;
    },
    async write(goodsId, source) {
      calls.write.push(String(goodsId));
      if (faults.write) throw faults.write;
      store.set(String(goodsId), structuredClone(source));
      return true;
    },
    async remove(goodsId) {
      calls.remove.push(String(goodsId));
      if (faults.remove) throw faults.remove;
      return store.delete(String(goodsId));
    },
    peek(goodsId) {
      const entry = store.get(String(goodsId));
      return entry ? structuredClone(entry) : null;
    },
  };
}

export function makeRawPublishSource({ singleSku = false, ...overrides } = {}) {
  const base = createSyntheticPublishSource({ goodsProperties: structuredClone(DEFAULT_GOODS_PROPERTIES) });
  if (singleSku) {
    base.skuText = '颜色\n白色';
    base.skuDimensions = [{ name: '颜色', values: [{ id: '1', text: '白色' }] }];
    base.skus = [base.skus[0]];
  }
  return { ...base, ...overrides };
}

export function makeSourceObservation({
  singleSku = false,
  goodsName,
  url = 'https://mobile.yangkeduo.com/goods.html?goods_id=123456',
  visitedObjects = 10,
  ...overrides
} = {}) {
  const valid = makeRawPublishSource({ singleSku, ...(goodsName !== undefined ? { goodsName } : {}) });
  return {
    goodsID: valid.goodsID,
    goodsName: valid.goodsName,
    catID: valid.catID,
    catID1: valid.catID1,
    catID2: valid.catID2,
    catID3: valid.catID3,
    price: valid.price,
    carousel: valid.carousel,
    skuText: valid.skuText,
    properties: valid.properties,
    detailImgs: valid.detailImgs,
    _fiberFound: true,
    _maskHint: false,
    _url: url,
    _title: valid.goodsName,
    _bodyLen: 800,
    _roots: 'app',
    _appWall: false,
    _decodedSkuSource: {
      goodsID: valid.goodsID,
      linePrice: valid.linePrice,
      skuDimensions: valid.skuDimensions,
      skus: valid.skus,
      goodsProperties: valid.goodsProperties,
      visitedObjects,
    },
    ...overrides,
  };
}

export function makeNormalizedCachedSource({ singleSku = false, ...overrides } = {}) {
  const valid = makeRawPublishSource({ singleSku });
  return {
    goodsID: valid.goodsID,
    goodsName: valid.goodsName,
    catID: valid.catID,
    catID1: valid.catID1,
    catID2: valid.catID2,
    catID3: valid.catID3,
    price: valid.price,
    sourceReferencePriceCents: 5900,
    carousel: valid.carousel,
    skuText: valid.skuText,
    skuDimensions: valid.skuDimensions,
    skus: valid.skus.map((sku) => ({
      sourceSkuId: sku.skuID,
      specValues: sku.specValues,
      sourcePriceCents: Math.round(Number(sku.groupPrice) * 100),
      sourceNormalPriceCents: Math.round(Number(sku.normalPrice) * 100),
      stock: sku.quantity,
      thumbUrl: sku.thumbUrl,
    })),
    goodsProperties: valid.goodsProperties,
    properties: valid.properties,
    detailImgs: valid.detailImgs,
    ...overrides,
  };
}

export function makeRawPublishProperty(id, pid, refPid, name, valueTexts, opts = {}) {
  const { templateModuleId: _ignored, ...raw } = createSyntheticPublishProperty(id, pid, refPid, name, valueTexts, opts);
  return raw;
}
