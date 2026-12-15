import { throwIfAborted } from '../../infra/abort.js';
import { PddCliError, ExitCodes } from '../../infra/errors.js';
import {
  GOODS_PUBLISH_CATEGORY_DETAIL,
  GOODS_PUBLISH_CATEGORY_IS_OPEN,
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_CREATE_DRAFT,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_QUERY_SPEC_BY_NAME,
  GOODS_PUBLISH_QUERY_SPEC_NAME_LIST,
  GOODS_PUBLISH_SAVE_DECORATION,
  GOODS_PUBLISH_SIZE_SPEC_CLASS,
  GOODS_PUBLISH_TEMPLATE,
  GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
  GOODS_PUBLISH_UPLOAD_SIGNATURE,
} from '../endpoints/goods-publish.js';
import { buildCategorySearchText } from '../goods-publish/category-resolver.js';
import { createLiveMerchantDraftEditor } from '../goods-publish/merchant-draft-editor.js';
import { readApiDynamicPropertyTemplate } from '../goods-publish/api-dynamic-properties.js';
import { mergeDynamicPropertyTemplate } from '../goods-publish/property-template.js';

function throwFixtureError(fixture, name) {
  if (!fixture?.__throws) return;
  const error = fixture.__error ?? {};
  throw new PddCliError({
    code: error.code ?? 'E_BUSINESS',
    message: error.message ?? `fixture ${name} error`,
    hint: error.hint ?? '',
    detail: error.detail ?? null,
    exitCode: error.exitCode ?? ExitCodes.BUSINESS,
  });
}

function tryLoadFixture(fixtureStore, relPath) {
  if (!fixtureStore || typeof fixtureStore.load !== 'function') return null;
  try {
    return fixtureStore.load(relPath);
  } catch (error) {
    if (error?.code !== 'E_FIXTURE_MISSING') throw error;
    return null;
  }
}

/**
 * In-memory empty source cache for fixture mode; never reads or writes disk cache dirs.
 */
export function createNullSourceGoodsCache() {
  const store = new Map();
  return Object.freeze({
    async read(goodsId) {
      const entry = store.get(String(goodsId));
      return entry ? structuredClone(entry) : null;
    },
    async write(goodsId, source) {
      store.set(String(goodsId), structuredClone(source));
      return true;
    },
    async remove(goodsId) {
      return store.delete(String(goodsId));
    },
  });
}

function defaultSourceObservation(goodsId) {
  const id = String(goodsId);
  return {
    goodsID: id,
    goodsName: 'Synthetic Cotton Tee',
    catID: 1003,
    catID1: 1001,
    catID2: 1002,
    catID3: 1003,
    price: '14.70',
    carousel: ['https://img.pddpic.com/carousel-1.jpg'],
    skuText: '颜色\n白色\n黑色',
    properties: '',
    detailImgs: ['https://img.pddpic.com/detail-1.jpg'],
    _fiberFound: true,
    _maskHint: false,
    _url: `https://mobile.yangkeduo.com/goods.html?goods_id=${id}`,
    _title: 'Synthetic Cotton Tee',
    _bodyLen: 800,
    _roots: 'app',
    _appWall: false,
    _decodedSkuSource: {
      goodsID: id,
      linePrice: '59',
      skuDimensions: [
        {
          name: '颜色',
          values: [
            { id: '1', text: '白色' },
            { id: '2', text: '黑色' },
          ],
        },
      ],
      skus: [
        {
          skuID: 'sku-w',
          groupPrice: '14.70',
          normalPrice: '25.80',
          quantity: 10,
          thumbUrl: 'https://img.pddpic.com/white.jpg',
          specValues: { 颜色: '白色' },
        },
        {
          skuID: 'sku-b',
          groupPrice: '16.00',
          normalPrice: '28.00',
          quantity: 0,
          thumbUrl: 'https://img.pddpic.com/black.jpg',
          specValues: { 颜色: '黑色' },
        },
      ],
      goodsProperties: [
        { name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' },
      ],
      visitedObjects: 10,
    },
  };
}

function toSourceObservation(raw, goodsId) {
  const cloned = structuredClone(raw);
  if (cloned._fiberFound !== undefined || cloned._decodedSkuSource !== undefined) {
    return {
      ...cloned,
      goodsID: cloned.goodsID ?? String(goodsId),
    };
  }
  const resolvedId = cloned.goodsID ?? String(goodsId);
  return {
    goodsID: resolvedId,
    goodsName: cloned.goodsName ?? '',
    catID: cloned.catID ?? cloned.catID3 ?? null,
    catID1: cloned.catID1 ?? null,
    catID2: cloned.catID2 ?? null,
    catID3: cloned.catID3 ?? cloned.catID ?? null,
    price: cloned.price ?? '14.70',
    carousel: cloned.carousel ?? [],
    skuText: cloned.skuText ?? '',
    properties: cloned.properties ?? '',
    detailImgs: cloned.detailImgs ?? [],
    _fiberFound: true,
    _maskHint: false,
    _url: `https://mobile.yangkeduo.com/goods.html?goods_id=${resolvedId}`,
    _title: cloned.goodsName ?? '',
    _bodyLen: 800,
    _roots: 'app',
    _appWall: false,
    _decodedSkuSource: {
      goodsID: resolvedId,
      ...(cloned.sourceReferencePriceCents != null
        ? { sourceReferencePriceCents: cloned.sourceReferencePriceCents }
        : { linePrice: cloned.linePrice }),
      skuDimensions: cloned.skuDimensions ?? [],
      skus: cloned.skus ?? [],
      goodsProperties: cloned.goodsProperties ?? cloned.goodsProperty ?? [],
      visitedObjects: 10,
    },
  };
}

export function createFixtureObserveSourcePage({ fixtureStore } = {}) {
  return async function observeFixtureSourcePage(page, goodsId) {
    const raw = tryLoadFixture(fixtureStore, `goods-publish/source.${goodsId}.json`)
      ?? tryLoadFixture(fixtureStore, 'goods-publish/source.json');
    if (raw) throwFixtureError(raw, 'goods-publish/source.json');

    const observation = raw
      ? toSourceObservation(raw, goodsId)
      : defaultSourceObservation(goodsId);
    const pageUrl = observation._url
      ?? page?.url?.()
      ?? `https://mobile.yangkeduo.com/goods.html?goods_id=${goodsId}`;
    return { earlyObservation: null, observation, pageUrl };
  };
}

export function createFixtureCategoryResolver({ fixtureStore } = {}) {
  return Object.freeze({
    async resolve(catIds, { signal } = {}) {
      throwIfAborted(signal);
      const raw = tryLoadFixture(fixtureStore, 'goods-publish/category.json');
      if (raw) throwFixtureError(raw, 'goods-publish/category.json');

      const catId1 = Number(catIds?.catId1 ?? catIds?.catID1 ?? 1001);
      const catId2 = Number(catIds?.catId2 ?? catIds?.catID2 ?? 1002);
      const catId3 = Number(catIds?.catId3 ?? catIds?.catID3 ?? catIds?.catID ?? 1003);
      const resolved = raw
        ? structuredClone(raw)
        : {
          root: '服饰',
          cates: ['服饰', '女装', 'T恤'],
          cat_id: catId3,
          cat_ids: [catId1, catId2, catId3, null],
          cats: ['服饰', '女装', 'T恤', null],
        };
      return {
        ...resolved,
        searchText: buildCategorySearchText(resolved),
      };
    },
  });
}

function defaultFixtureSpecNames() {
  return [
    { id: 8640, label: '颜色', key: 'type1', recommended: true },
    { id: 8641, label: '颜色分类', key: 'type1', recommended: true },
    { id: 1445193069, label: '尺码', key: 'type2', recommended: true },
    { id: 1445193070, label: '参考分类', key: 'type2', recommended: true },
  ];
}

function buildDefaultCategoryDetail(fixtureStore, catId) {
  const raw = tryLoadFixture(fixtureStore, 'goods-publish/category.json');
  if (raw) throwFixtureError(raw, 'goods-publish/category.json');
  const numericCatId = Number(catId || raw?.cat_id || 1003);
  const rawIds = Array.isArray(raw?.cat_ids) ? raw.cat_ids : [1001, 1002, numericCatId, 0];
  const catIds = [
    Number(rawIds[0] || 0),
    Number(rawIds[1] || 0),
    Number(rawIds[2] || numericCatId),
    Number(rawIds[3] || 0),
  ];
  const rawCats = Array.isArray(raw?.cats)
    ? raw.cats
    : (Array.isArray(raw?.cates) ? raw.cates : ['服饰', '女装', 'T恤', null]);
  const cats = [0, 1, 2, 3].map((idx) => (rawCats[idx] ? String(rawCats[idx]).trim() : null));
  return {
    catId: numericCatId,
    catIds,
    cats,
    categoryPath: cats.filter(Boolean).join(' > '),
    invalidQualification: false,
    priceRangeRatio: null,
    raw: { success: true, errorCode: 0, result: { id: numericCatId } },
  };
}

function buildDefaultCommitDetail(savedPayload, params) {
  const saved = savedPayload ?? {};
  const raw = {
    success: true,
    error_code: 1000000,
    result: {
      id: saved.goods_commit_id ?? params?.goods_commit_id ?? '7001',
      goods_name: saved.goods_name ?? '',
      cost_template_id: saved.cost_template_id ?? null,
      galleries: Array.isArray(saved.gallery) ? saved.gallery : [],
      sku: Array.isArray(saved.skus) ? saved.skus : [],
      ...(saved.two_pieces_discount != null ? { two_pieces_discount: saved.two_pieces_discount } : {}),
      size_spec_id: saved.size_spec_id ?? null,
    },
  };
  return { detail: raw.result, raw };
}

function createFixturePublishClient(baseClient, { fixtureStore, state }) {
  let specIdCounter = 0;

  async function callBase(spec, params, ctx) {
    if (typeof baseClient?.call === 'function') {
      return baseClient.call(spec, params, ctx);
    }
    const { data } = await baseClient.execute(spec, params, ctx);
    return data;
  }

  function hasEndpointFixture(spec) {
    return tryLoadFixture(fixtureStore, `endpoints/${spec.name}.json`) !== null;
  }

  return {
    async call(spec, params = {}, ctx = {}) {
      if (spec === GOODS_PUBLISH_CATEGORY_DETAIL) {
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : buildDefaultCategoryDetail(fixtureStore, params.cat_id);
      }
      if (spec === GOODS_PUBLISH_CATEGORY_IS_OPEN) {
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { open: true, raw: { success: true, errorCode: 0, result: { [params.cat_id]: true } } };
      }
      if (spec === GOODS_PUBLISH_CREATE_DRAFT) {
        const draftFixture = tryLoadFixture(fixtureStore, 'goods-publish/draft.json');
        if (draftFixture) {
          throwFixtureError(draftFixture, 'goods-publish/draft.json');
          return {
            goods_commit_id: String(draftFixture.goodsCommitId ?? draftFixture.goods_commit_id ?? '7001'),
            goods_id: String(draftFixture.goodsId ?? draftFixture.goods_id ?? '5001'),
            raw: draftFixture,
          };
        }
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { goods_commit_id: '7001', goods_id: '5001', raw: { success: true, errorCode: 0 } };
      }
      if (spec === GOODS_PUBLISH_TEMPLATE && state.savedPayload) {
        const regular = state.savedPayload.goods_properties.filter((entry) => entry.spec_id == null);
        return { savedProperties: { ok: true, regular } };
      }
      if (spec === GOODS_PUBLISH_QUERY_SPEC_NAME_LIST) {
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { specs: defaultFixtureSpecNames(), raw: { success: true, errorCode: 0 } };
      }
      if (spec === GOODS_PUBLISH_QUERY_SPEC_BY_NAME) {
        if (hasEndpointFixture(spec)) return callBase(spec, params, ctx);
        specIdCounter += 1;
        const specId = 31958274900 + specIdCounter;
        return { specId, raw: { success: true, errorCode: 0, result: specId } };
      }
      if (spec === GOODS_PUBLISH_UPLOAD_SIGNATURE) {
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { signature: 'FIXTURE_SIGN' };
      }
      if (spec === GOODS_PUBLISH_SIZE_SPEC_CLASS) {
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { leafClassId: null, raw: { success: true, errorCode: 0, result: null } };
      }
      if (spec === GOODS_PUBLISH_EDIT_DRAFT) {
        state.savedPayload = params.payload ?? null;
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { success: true, raw: { success: true, errorCode: 0, result: true } };
      }
      if (spec === GOODS_PUBLISH_SAVE_DECORATION) {
        state.savedDecorationFloors = Array.isArray(params.decoration_floor_list)
          ? params.decoration_floor_list
          : [];
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : { success: true, raw: { success: true, errorCode: 0, result: true } };
      }
      if (spec === GOODS_PUBLISH_QUERY_DECORATION) {
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : {
            floorList: state.savedDecorationFloors,
            decoration: { floor_list: state.savedDecorationFloors },
            raw: { success: true, errorCode: 0, result: { floor_list: state.savedDecorationFloors } },
          };
      }
      if (spec === GOODS_PUBLISH_COMMIT_DETAIL) {
        const detailOverride = tryLoadFixture(fixtureStore, 'goods-publish/draft-detail.json');
        if (detailOverride) {
          throwFixtureError(detailOverride, 'goods-publish/draft-detail.json');
          const cloned = structuredClone(detailOverride);
          return { detail: cloned?.result ?? null, raw: cloned };
        }
        return hasEndpointFixture(spec)
          ? callBase(spec, params, ctx)
          : buildDefaultCommitDetail(state.savedPayload, params);
      }
      return callBase(spec, params, ctx);
    },
  };
}

export function createFixtureMerchantDraftEditor({
  fixtureStore,
  endpoint,
  clock,
  convergeDynamic,
  preparePayload,
  verifyDetail,
} = {}) {
  const state = {
    dynamicStep: 0,
    savedPayload: null,
    savedDecorationFloors: [],
  };

  const liveEditor = createLiveMerchantDraftEditor({
    endpoint,
    mode: 'fixture',
    clock,
    checkRisk: async () => {},
    convergeDynamic,
    preparePayload: (rawBody, opts) => {
      const override = tryLoadFixture(fixtureStore, 'goods-publish/edit-payload.json');
      if (override) {
        throwFixtureError(override, 'goods-publish/edit-payload.json');
        const merged = { ...(typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody), ...structuredClone(override) };
        return preparePayload(merged, opts);
      }
      return preparePayload(rawBody, opts);
    },
    verifyDetail,
    readApiDynamicTemplate: async (args) => {
      const raw = tryLoadFixture(fixtureStore, 'goods-publish/dynamic-template.json');
      if (raw) {
        throwFixtureError(raw, 'goods-publish/dynamic-template.json');
        const steps = Array.isArray(raw.steps) ? raw.steps : [];
        const definitions = steps[state.dynamicStep];
        state.dynamicStep += 1;
        return definitions ? mergeDynamicPropertyTemplate(args.currentTemplate, definitions) : args.currentTemplate;
      }
      if (tryLoadFixture(fixtureStore, `endpoints/${GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY.name}.json`) !== null) {
        return readApiDynamicPropertyTemplate(args);
      }
      return args.currentTemplate;
    },
    uploadCarousel: async (urls) => ({
      uploaded: (urls ?? []).map((url, idx) => ({ sourceIndex: idx, url, width: 800, height: 800 })),
      warnings: [],
    }),
    uploadSkuPreviews: async (previewPlan) => (previewPlan ?? []).map((item, idx) => ({
      merchantColor: item.merchantColor,
      uploadedImageUrl: `https://img.pddpic.com/fixture-uploaded-${idx + 1}.jpg`,
      width: 500,
      height: 500,
    })),
    uploadDetail: async (urls) => ({
      uploaded: (urls ?? []).map((url, idx) => ({ sourceIndex: idx, url, width: 750, height: 1000 })),
      warnings: [],
    }),
  });

  return Object.freeze({
    openDraft(args = {}) {
      state.dynamicStep = 0;
      state.savedPayload = null;
      state.savedDecorationFloors = [];
      const client = createFixturePublishClient(args.client ?? endpoint, { fixtureStore, state });
      return liveEditor.openDraft({ ...args, client });
    },
    populateAndSaveDraft(args = {}) {
      const client = createFixturePublishClient(args.client ?? endpoint, { fixtureStore, state });
      return liveEditor.populateAndSaveDraft({ ...args, client });
    },
    submitDraft(draft, args = {}) {
      const client = createFixturePublishClient(args.client ?? endpoint, { fixtureStore, state });
      return liveEditor.submitDraft(draft, { ...args, client });
    },
  });
}
