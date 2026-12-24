import { toLocalDate } from '../../src/infra/units.js';

const success = (result) => ({ success: true, errorCode: 1000000, result });

export function createTrafficFixtures() {
  const end = '2026-10-30';
  return {
    'endpoints/traffic.readyTime.json': success(end),
    'endpoints/traffic.overviewList.json': success([
      { statDate: '2026-10-29', uv: 10, pv: 20, guv: 8, gpv: 15, payOrdrUsrCnt: 2, payOrdrCnt: 3,
        payOrdrAmt: 12.34, payUvRto: 0.2, payOrdrAup: 4.11, uvCfmVal: 1.234, uv1dPln: 5, uv1dOst: 20 },
      { statDate: end, uv: 20, pv: 30, guv: 18, gpv: 25, payOrdrUsrCnt: 4, payOrdrCnt: 5,
        payOrdrAmt: 23.45, payUvRto: 0.2, payOrdrAup: 4.69, uvCfmVal: 1.1725, uv1dPln: 8, uv1dOst: 25 },
    ]),
    'endpoints/traffic.todayFlow.json': success({ muvRt: 377, mpvRt: 912, guvRt: 350, gpvRt: 801 }),
    'endpoints/traffic.todayTrade.json': success({ dayList: null, delayData: false,
      todayRtList: [
        { hr: '00', payOrdrAmt: 12.5, payOrdrCnt: 1, payOrdrUsrCnt: 1, payOrdrAup: 12.5, payUvRto: 0.0125 },
        { hr: '01', payOrdrAmt: 745.364, payOrdrCnt: 39, payOrdrUsrCnt: 36, payOrdrAup: 19.112, payUvRto: 0.09549,
          sucRfOrdrAmt1d: null, sucRfOrdrCnt1d: null, mallFavCnt: 3, uvCfmVal: 1.98, payOrdrAmtPct: null },
      ],
      yesterdayRtList: [{ hr: '00', payOrdrAmt: 99, payOrdrCnt: 9, payOrdrUsrCnt: 9 }],
      todayPerHourRtList: [{ hr: '01', payOrdrAmt: 732.86, payOrdrCnt: 38, payOrdrUsrCnt: 35 }] }),
  };
}

export function createGoodsTrafficFixtures({ promo = true, count = 3 } = {}) {
  const fixtures = { 'endpoints/traffic.readyTime.json': success('2026-10-30') };
  for (let page = 1; page <= Math.max(1, Math.ceil(count / 50)); page += 1) {
    const items = Array.from({ length: Math.min(50, count - (page - 1) * 50) }, (_unused, index) => ({
      goodsId: String(101 + (page - 1) * 50 + index), goodsName: '合成商品', goodsUv: 100, goodsPv: 200,
      goodsFavCnt: 3, ordrCrtUsrCnt: 5, ordrVstrRto: 0.05, goodsVcr: 0.02, payOrdrRto: 0.4,
      payOrdrCnt: 4, payOrdrGoodsQty: 5, payOrdrUsrCnt: 2, payOrdrAmt: 20, cnsltUsrQty: 1,
      cate3Name: '合成类目', hdThumbUrl: 'SYN-PRIVATE', adStrategyJumpUrl: 'SYN-PRIVATE', peerPerfUv: 5,
    }));
    const suffix = page === 1 ? '' : `.page${page}`;
    fixtures[`endpoints/traffic.goodsDetailList${suffix}.json`] = success({ goodsDetailList: items, totalNum: count });
  }
  fixtures['endpoints/promo.goodsPromotionList.json'] = success(promo ? { adInfos: [
    { goodsId: '101', reportInfo: { directOrderNum: 1, indirectOrderNum: 1, directGmv: 1230,
      indirectGmv: { value: 2 }, spend: { value: 123, unit: 'PERCENT', unitCode: 100 }, click: 3 } },
    { goodsId: '103', reportInfo2: { directOrderNum: 10, indirectOrderNum: 0, directGmv: 30000,
      indirectGmv: 0, spend: 1000, click: 20 } },
  ] } : { adInfos: null, totalAdNum: 0 });
  fixtures['endpoints/traffic.goodsTodayOverview.json'] = success({
    payOrdrAmt: '99.99', payOrdrCnt: '9', payUvRto: '8.88%', gpv: '999', guv: '888', vstGoodsCnt: '5',
    payOrdrAmtRt: '1,203.64', payOrdrCntRt: '39', payUvRtoRt: '9.55%', gpvRt: '801', guvRt: '350',
    vstGoodsCntRt: '2', newMerchant: false,
  });
  fixtures['endpoints/traffic.goodsTodayStat.json'] = success({
    todayGoodsDetail: {
      statDate: '2026-10-31', statHr: null, payOrdrAmt: 745.364, payOrdrAmtCent: 74536, payOrdrCnt: 39,
      payOrdrUsrCnt: 37, payOrdrGoodsQty: 42, goodsUv: 350, goodsPv: 801, ordrVstrRto: 0.12,
      payOrdrRto: 0.85, goodsVcr: 0.1057, goodsFavCnt: 14, imprUsrCnt: 1200, cnsltUsrQty: 6,
    },
    yesterdayGoodsDetail: { payOrdrAmt: 8888, payOrdrCnt: 999 },
    todayGoodsDetailList: [
      { statDate: '2026-10-31', statHr: '02', payOrdrAmt: 200.5, payOrdrAmtCent: 20050, payOrdrCnt: 10,
        payOrdrUsrCnt: 10, payOrdrGoodsQty: 11, goodsUv: 120, goodsPv: 300, ordrVstrRto: 0.1,
        payOrdrRto: 0.8, goodsVcr: 0.0833, goodsFavCnt: 5, imprUsrCnt: 500, cnsltUsrQty: 2 },
      { statDate: '2026-10-31', statHr: '00', payOrdrAmt: null, payOrdrAmtCent: null, payOrdrCnt: null,
        payOrdrUsrCnt: null, payOrdrGoodsQty: null, goodsUv: 15, goodsPv: 25, ordrVstrRto: null,
        payOrdrRto: null, goodsVcr: null, goodsFavCnt: 1, imprUsrCnt: 40, cnsltUsrQty: 0 },
    ],
    yesterdayGoodsDetailList: [{ statDate: '2026-10-30', statHr: '23', payOrdrAmt: 9999 }],
  });
  return fixtures;
}

export function createCustomerServiceFixtures() {
  const summary = { consultUserCnt: 3, needManuReplyConsultUserCnt: 3, receiveUserCnt: 3,
    manuReplyRate3Min: 1, manuReplyRate30s: 0.666666, artificialResponseTime: 14.666,
    unsatisfiedServeScoreCnt: 0, serveRefundCnt: 0, complainCsUserCnt: 0 };
  const empty = Object.fromEntries(Object.keys(summary).map((key) => [key, null]));
  const reference = { avgReplyTimeTop10: 5.555, avgReplyTimeTotal: 20,
    cs_name: 'SYN-CS-PRIVATE', consultUserCntCompare: 99, reply30sRateStapleRank: 5 };
  const daysAgo = (count) => toLocalDate(Date.now() - count * 86400000);
  const salesNoise = { csCanImproveSalesAmount: 23.14, inquiryOrderUserCntCompare: 0.5 };
  const salesAverages = { inquiryConfirmRateTop10Avg: 0.817113, inquiryConfirmRateTotalAvg: 0.278309 };
  const salesRow = (count, values, averages = salesAverages) => ({ statDate: daysAgo(count),
    inquiryOrderUserCnt: null, groupUserCnt: null, inquiryOrderTransformRate: null, csSalesAmount: null,
    csCanImproveSalesAmount: 0, ...averages, ...values });
  return {
    'endpoints/cs.overview.json': success({ ...summary, ...reference }),
    'endpoints/cs.monthTrend.json': success([
      { ...empty, ...reference, statDate: daysAgo(2) },
      { ...summary, ...reference, statDate: daysAgo(1) },
    ]),
    'endpoints/cs.salesOverview.json': success({ inquiryOrderUserCnt: 12, groupUserCnt: 6,
      inquiryOrderTransformRate: 0.5, csSalesAmount: 153.666, ...salesNoise }),
    'endpoints/cs.monthSalesTrend.json': success([
      salesRow(7, { inquiryOrderUserCnt: 12, groupUserCnt: 6, inquiryOrderTransformRate: 0.5,
        csSalesAmount: 153.666, csCanImproveSalesAmount: 23.14 }),
      salesRow(6, {}),
      salesRow(5, { inquiryOrderUserCnt: 0, groupUserCnt: 0 }),
      salesRow(4, { inquiryOrderUserCnt: 2, groupUserCnt: 0, inquiryOrderTransformRate: 0 }),
      salesRow(3, { csCanImproveSalesAmount: null },
        { inquiryConfirmRateTop10Avg: null, inquiryConfirmRateTotalAvg: null }),
    ]),
    'endpoints/cs.todayRealtime.json': success({ consultUserCnt: 18, needReplyUserCnt: 2,
      manuReceiveUserCnt: 16, replyRate3Min: 0.875, replyRate3MinThreshold: 0.5, cs_name: 'SYN-CS-PRIVATE' }),
    'endpoints/cs.todayUnreply.json': success({ unreply_num: 1, cs_name: 'SYN-CS-PRIVATE' }),
    'endpoints/cs.todayHourConsult.json': success({
      total: 4,
      list: [
        { hour: 23, replyUser3Min: 0, unReplyUser3Min: 0 },
        { hour: 10, replyUser3Min: 4, unReplyUser3Min: 1, extra: 'SYN-CS-PRIVATE' },
        { hour: 0, replyUser3Min: 0, unReplyUser3Min: 0 },
        { hour: 9, replyUser3Min: 3, unReplyUser3Min: 0 },
      ],
    }),
  };
}

function syntheticReview(index) {
  return upstreamReview({
    goodsId: 101 + index,
    score: index === 1 ? 3 : 0,
    descScore: 3,
    logisticsScore: 2,
    serviceScore: 1,
    comment: '联系13812345678，描述不符',
    appendReview: index % 2 ? '追评13987654321' : { comment: '追评13987654321', name: 'SYN-REVIEW-PRIVATE' },
    keywords: ['描述不符'],
    reply: index % 2 ? '' : 'SYN-REVIEW-PRIVATE',
    pictures: ['SYN-REVIEW-PRIVATE/photo1', 'SYN-REVIEW-PRIVATE/photo2'],
    video: 'SYN-REVIEW-PRIVATE/video',
  });
}

const REVIEW_PAGE_SIZE = 40;
const GOODS_SCORES_PAGE_SIZE = 10;

function syntheticGoodsScore(index) {
  const excluded = {
    todayEvaluationCount: 3, avgDescRank: 12, avgLgstRank: 15, avgServRank: 18,
    starless4OrdrDfltRevCnt1m: 4, avgUapplDescRevScr1m: 4.8947, avgAntiDescCtgrpRevScrPct1m: 0,
    hdThumbUrl: 'https://img.example.test/SYN-GOODS-THUMB.jpg', goodsStatus: 1,
  };
  if (index === 1) {
    return { goodsId: 202, goodsName: '零评价商品', goodsUnfkUndfltRevCnt1m: 0,
      avgDescRevScr1m: 0, avgLgstRevScr1m: 0, avgServRevScr1m: 0, ...excluded };
  }
  return { goodsId: 201 + index, goodsName: `合成商品${index + 1}`, goodsUnfkUndfltRevCnt1m: 38,
    avgDescRevScr1m: 4.89473684, avgLgstRevScr1m: 4.756, avgServRevScr1m: 4.912, ...excluded };
}

function addPagedFixtures(fixtures, endpointName, total, pageSize, buildPayload) {
  for (let pageNo = 1; pageNo <= Math.max(1, Math.ceil(total / pageSize)); pageNo += 1) {
    const offset = (pageNo - 1) * pageSize;
    const size = Math.min(pageSize, total - offset);
    const suffix = pageNo === 1 ? '' : `.page${pageNo}`;
    fixtures[`endpoints/${endpointName}${suffix}.json`] = success(buildPayload(offset, size));
  }
}

export function createUpstreamAfterSalesCase(overrides = {}) {
  return {
    id: 123456, orderSn: 'SYN-AFTER-SALES-ORDER', goodsName: '样例商品', goodsSpec: 'L', goodsNumber: 1,
    afterSalesType: 2, afterSalesTypeName: '退货退款', afterSalesStatus: 5, afterSalesTitle: '退款已到账',
    sellerAfterSalesShippingStatus: 1, sellerAfterSalesShippingStatusDesc: '已发货',
    afterSalesReasonCode: 88, afterSalesReasonDesc: '不想要了',
    refundAmount: 1778, orderAmount: 1478, receiveAmount: 1778,
    createdAt: 1700000000, closeTime: 0, reverseTrackingNumber: '',
    thumbUrl: 'SYN-AFTER-SALES-PRIVATE-IMAGE', mallRemark: 'SYN-AFTER-SALES-PRIVATE-REMARK',
    uid: 'SYN-AFTER-SALES-PRIVATE-UID', returnAddressId: 'SYN-AFTER-SALES-PRIVATE-ADDRESS',
    actions: [{ actionName: 'SYN-AFTER-SALES-PRIVATE-ACTION' }], expireActionDesc: 'SYN-AFTER-SALES-PRIVATE-EXPIRY',
    ...overrides,
  };
}

export function createUpstreamAfterSalesParams(overrides = {}) {
  return {
    reasonCodeParams: { 七天无理由退货: [88, 66, 197], 质量问题: [81] },
    ...overrides,
  };
}

export function createAfterSalesFixtures({
  count = 1,
  items = Array.from({ length: count }, (_, index) => createUpstreamAfterSalesCase({ id: 123456 + index })),
  total = items.length,
  params = success(createUpstreamAfterSalesParams()),
} = {}) {
  const fixtures = { 'endpoints/after_sales.params.json': params };
  addPagedFixtures(fixtures, 'after_sales.list', items.length, 100, (offset, size) => ({
    total, list: items.slice(offset, offset + size),
  }));
  return fixtures;
}

function upstreamReview(overrides = {}) {
  return {
    goodsId: 101,
    createTime: 1793376000,
    score: 0,
    descScore: 5,
    logisticsScore: 5,
    serviceScore: 5,
    comment: '合成评价正文',
    appendReview: null,
    keywords: [],
    reply: '',
    pictures: [],
    video: null,
    name: 'SYN-REVIEW-PRIVATE',
    avatar: 'SYN-REVIEW-PRIVATE',
    orderSn: 'SYN-REVIEW-PRIVATE',
    orderId: 'SYN-REVIEW-PRIVATE',
    specs: 'SYN-REVIEW-PRIVATE',
    thumbUrl: 'SYN-REVIEW-PRIVATE',
    goodsInfoUrl: 'SYN-REVIEW-PRIVATE',
    orderSnapshotInfo: { name: 'SYN-REVIEW-PRIVATE' },
    ...overrides,
  };
}

export function createReviewFixtures({ count = 41, goodsScoresCount = 2, reviews = null, totalRows = null } = {}) {
  const fixtures = {
    'endpoints/reviews.keywordAgg.json': success({
      positiveKeywordList: [{ keywordName: '做工好', num: 4 }], negativeKeywordList: [{ keywordName: '描述不符', num: 2 }],
    }),
    'endpoints/reviews.typeAgg.json': success({ typeList:
      ['商品质量', '商品描述', '商品价格', '商家服务', '物流问题'].map((typeName, index) =>
        ({ typeName, positive: index === 0 ? 4 : 0, negative: index === 1 ? 5 : 0, proportion: index === 0 ? 44 : 14 })),
    }),
  };
  const resolvedCount = reviews ? reviews.length : count;
  const resolvedTotal = totalRows ?? resolvedCount;
  addPagedFixtures(fixtures, 'reviews.list', resolvedCount, REVIEW_PAGE_SIZE, (offset, size) => ({
    totalRows: resolvedTotal,
    data: reviews ? reviews.slice(offset, offset + size) : Array.from({ length: size }, (_unused, index) => syntheticReview(offset + index)),
  }));
  addPagedFixtures(fixtures, 'reviews.goodsScores', goodsScoresCount, GOODS_SCORES_PAGE_SIZE, (offset, size) => ({
    mallOprGoodsCntStd: goodsScoresCount,
    goodsEvaluates: Array.from({ length: size }, (_unused, index) => syntheticGoodsScore(offset + index)),
  }));
  return fixtures;
}

export function createGoodsReviewFilterFixtures() {
  const dropped = [
    upstreamReview({ goodsId: 1001, status: 4, comment: '该用户未填写文字评价' }),
    upstreamReview({ goodsId: 1002, status: 4, comment: '该用户觉得商品较好' }),
    upstreamReview({ goodsId: 1003, status: 4, comment: '该用户觉得商品很好，给出了5星好评' }),
    upstreamReview({ goodsId: 1004, status: 4, comment: '即使写了其他文本只要status为4也按占位' }),
    upstreamReview({ goodsId: 1005, comment: '该用户未填写文字评价' }),
    upstreamReview({ goodsId: 1006, comment: '该用户觉得商品较好' }),
    upstreamReview({ goodsId: 1007, comment: '该用户觉得商品很好，给出了5星好评' }),
    upstreamReview({ goodsId: 1008, comment: '该用户觉得商品稍有不足' }),
    upstreamReview({ goodsId: 1009, comment: '该用户觉得商品不符合预期' }),
    upstreamReview({ goodsId: 1010, comment: '该用户觉得商品一般' }),
    upstreamReview({ goodsId: 1011, comment: '该用户觉得商品很好，给出去了5星好评' }),
    upstreamReview({ goodsId: 1012, status: 2, comment: '' }),
    upstreamReview({ goodsId: 1013, status: 2, comment: '  \n\t  ' }),
    upstreamReview({ goodsId: 1014, status: 2, comment: '。。。！！！' }),
    upstreamReview({ goodsId: 1015, status: 2, comment: '★☆~👍👍👍' }),
    upstreamReview({ goodsId: 1016, status: 2, comment: '666111' }),
    upstreamReview({ goodsId: 1017, status: 2, comment: '好好' }),
    upstreamReview({ goodsId: 1018, status: 2, comment: 'AaAa' }),
    upstreamReview({ goodsId: 1019, status: 2, comment: '好！好！' }),
    upstreamReview({ goodsId: 1020, descScore: 4, comment: '', pictures: ['SYN-REVIEW-PRIVATE/p1'], video: 'SYN-REVIEW-PRIVATE/v1' }),
    upstreamReview({ goodsId: 1021, descScore: 5, comment: ' ', keywords: ['做工好'] }),
    upstreamReview({ goodsId: 1022, status: 2, descScore: 5, comment: '\u2139\uFE0F' }),
    upstreamReview({ goodsId: 1023, status: 2, score: 0, descScore: 0, comment: '' }),
  ];
  const kept = [
    upstreamReview({ goodsId: 2001, status: 2, comment: '差' }),
    upstreamReview({ goodsId: 2002, status: 2, comment: '假' }),
    upstreamReview({ goodsId: 2003, status: 2, comment: '破了' }),
    upstreamReview({ goodsId: 2004, status: 2, comment: '尺码小' }),
    upstreamReview({ goodsId: 2005, status: 2, comment: '38码' }),
    upstreamReview({ goodsId: 2006, status: 4, comment: '该用户觉得商品很好，给出了5星好评', appendReview: '追评字符串13987654321有划痕' }),
    upstreamReview({ goodsId: 2007, status: 4, comment: '该用户觉得商品较好',
      appendReview: { comment: '追评对象13812345678少配件', name: 'SYN-REVIEW-PRIVATE', orderSn: 'SYN-REVIEW-PRIVATE' } }),
    upstreamReview({ goodsId: 2008, status: 4, descScore: 3, comment: '该用户未填写文字评价' }),
    upstreamReview({ goodsId: 2009, status: 2, descScore: 2, comment: '联系13812345678处理' }),
    upstreamReview({ goodsId: 2010, status: 4, score: 3, descScore: 5, comment: '该用户未填写文字评价' }),
  ];
  const all = [...dropped, ...kept];
  return {
    fixtures: createReviewFixtures({ reviews: all }),
    droppedIds: dropped.map((item) => String(item.goodsId)),
    keptIds: kept.map((item) => String(item.goodsId)),
    totalCount: all.length,
  };
}

export const SAMPLE_LIST_STATS = Object.freeze({
  total: 4,
  refund_count: 1,
  after_sales_count: 1,
  refund_rate: 0.25,
  shipping_seconds: { p95: 36000 },
  status_distribution: { '已发货，待收货': 4 },
});

export const SYNTHETIC_PII_VALUES = Object.freeze([
  'SYN-RECEIVER', 'SYN-MOBILE-13800000000', 'SYN-CONTACT-MOBILE', 'SYN-NICK',
  'SYN-ADDRESS', 'SYN-REFUND-ADDR', 'SYN-REFUND-PHONE',
  'SYN-SHIPPING-PHONE', 'SYN-DELIVERY-PHONE',
]);

export function createUpstreamOrder(overrides = {}) {
  return {
    order_sn: 'SYN-1',
    order_status: 1,
    order_status_str: '已发货，待收货',
    goods_id: 101,
    goods_name: 'Tea',
    spec: '默认',
    goods_number: 2,
    goods_price: 1250,
    goods_amount: 2500,
    merchant_discount: 100,
    platform_discount: 50,
    duoduo_pay_discount: 0,
    shipping_amount: 0,
    order_amount: 2350,
    order_time: 1700000000,
    promise_shipping_time: 1700172800,
    shipping_time: 1700003600,
    payment_start_time: 0,
    receive_time: 0,
    tracking_number: 'SYNTRACK001',
    buyer_memo: '',
    after_sales_status: null,
    waybillDTOList: [{ shippingName: 'SYN 快递', shippingPhone: 'SYN-SHIPPING-PHONE' }],
    isLuckyFlag: 0, mallRemarkTag: null, groupStatus: 1, risk_status: 0, showPrepareTag: false,
    province_name: 'SYN-PROVINCE',
    city_name: 'SYN-CITY',
    district_name: 'SYN-DISTRICT',
    receive_name: 'SYN-RECEIVER',
    receive_mobile: 'SYN-MOBILE-13800000000',
    contactMobile: 'SYN-CONTACT-MOBILE',
    nickname: 'SYN-NICK',
    consumerAddress: 'SYN-ADDRESS',
    refundAddressInfo: { address: 'SYN-REFUND-ADDR', phone: 'SYN-REFUND-PHONE' },
    deliveryManPhone: 'SYN-DELIVERY-PHONE',
    ...overrides,
  };
}

export function createUpstreamGoods(overrides = {}) {
  return {
    goods_id: 101,
    goods_name: 'Tea',
    quantity: 10,
    sku_price: [1590, 1990],
    sku_group_price: [1290, 1690],
    origin_sku_group_price: [1490, 1890],
    promotion_goods: {
      min_price: 1190, max_price: 1590, activity_id: 9001, activity_type: 3,
      activity_name: 'Synthetic 限时折扣', enroll_id: 9002, activity_url_id: 'SYN-URL', activity_id_for_b: 9003,
    },
    mall_id: 900001,
    thumb_url: 'https://example.invalid/thumb.jpg', is_onsale: 1, out_goods_sn: 'SYN-OUT', sold_quantity: 3,
    sold_quantity_for_thirty_days: 1, fav_cnt: 5, costTemplateId: 3001,
    created_at: 1700000000, updated_at: 1700086400,
    sku_list: [
      createUpstreamSku(),
      createUpstreamSku({ skuId: 1012, spec: '蓝色-L', skuQuantity: 4, isOnsale: 0 }),
    ],
    ...overrides,
  };
}

export function createUpstreamSku(overrides = {}) {
  return {
    skuId: 1011, spec: '红色-M', skuQuantity: 6, isOnsale: 1,
    thumbUrl: 'https://example.invalid/sku.jpg', skuPrice: 1590, outSkuSn: 'SYN-SKU-OUT',
    ...overrides,
  };
}

export function createUpstreamOrderDetail(overrides = {}) {
  const { waybillDTOList: _waybills, ...base } = createUpstreamOrder();
  return {
    ...base,
    order_sn: 'SYN-DETAIL',
    shipping_name: 'SYN 快递',
    pay_time: 1700000060,
    group_time: 1700000120,
    invoice_apply_status_str: '未申请',
    ...overrides,
  };
}

export const SAMPLE_GOODS = Object.freeze([
  { goods_id: 101, goods_name: 'Tea', quantity: 0, sold_quantity_30d: 0 },
  { goods_id: 202, goods_name: 'Cup', quantity: 9, sold_quantity_30d: 2 },
  { goods_id: 303, goods_name: 'Plate', quantity: 10, sold_quantity_30d: 0 },
  { goods_id: 404, goods_name: 'Bag', quantity: 15, sold_quantity_30d: 0 },
]);

export const SAMPLE_PROMO_ENTITIES = Object.freeze([
  { planId: 'p1', adId: 'a1', goodsId: '101', scenesType: 1, impression: 100, click: 10, spend: 100, gmv: 300 },
  { plan_id: 'p1', ad_id: 'a1', goods_id: '101', scenesType: 1, impression: 300, click: 30, cost: '300', gmv: '300' },
  { planId: 'p2', adId: 'a2', goodsId: '202', scenesType: 2, impression: 100, click: 0, spend: 100, gmv: 0 },
]);

export const SAMPLE_SEGMENTATION_INPUT = Object.freeze({
  goods: [
    { goods_id: '101', goods_name: 'Tea', quantity: 12, sold_quantity_30d: 6 },
    { goods_id: '202', goods_name: 'Cup', quantity: 0, sold_quantity_30d: 3 },
  ],
});

export function createFactResponses() {
  return {
    'endpoints/orders.list.json': {
      success: true,
      result: { totalItemNum: 1, pageItems: [createUpstreamOrder()] },
    },
    'endpoints/orders.detail.json': { success: true, result: createUpstreamOrderDetail() },
    'endpoints/orders.stats.json': { success: true, result: { unship: 1, unship12h: 0, delay: 0, unreceive: 0 } },
    'endpoints/orders.regionDistribution.json': success({
      delayData: 0,
      geographyDistributionVOList: [
        { provinceName: '浙江', provinceId: 31, statDate: '2026-11-21', cfmOrdrAmt: 25.4, cfmOrdrAmtCent: 2540,
          cfmOrdrCnt: 1, cfmOrdrUsrCnt: 1, cfmOrdrAup: 25.4, cfmOrdrAupCent: 2540, cfmOrdrAop: 25.4, cfmOrdrAopCent: 2540,
          receive_name: 'SYN-RECEIVER' },
        { provinceName: '广东', provinceId: 6, statDate: '2026-11-21', cfmOrdrAmt: 820.4, cfmOrdrAmtCent: 82040,
          cfmOrdrCnt: 44, cfmOrdrUsrCnt: 37, cfmOrdrAup: 22.1729, cfmOrdrAupCent: 2217, cfmOrdrAop: 18.6454, cfmOrdrAopCent: 1865 },
      ],
    }),
    'endpoints/goods.list.json': { success: true, result: { total: 1, goods_list: [createUpstreamGoods()] } },
    'endpoints/goods.publish.cost_template_list.json': {
      cost_template_list: [{ id: 3001, name: 'Synthetic 包邮', free_province_need: null }, { id: 3002, name: 'Synthetic 偏远', free_province_need: null }],
    },
    'endpoints/promo.entityReport.json': {
      success: true,
      result: {
        entityReportList: [{ planId: 'p1', adId: 'a1', goodsId: '101', goodsName: 'Tea', reportInfo: {
          cost: { value: '100' }, gmv: { value: '125' }, impression: 100, click: 10,
        } }],
        totalSumReport: { cost: { value: '100' }, gmv: { value: '125' }, impression: 100, click: 10 },
      },
    },
  };
}

export function createFactFixtures() {
  return createFactResponses();
}

export function createUpstreamExperience(overrides = {}) {
  return {
    mallId: 'SYN-EXPERIENCE-ID', mallName: 'SYN-EXPERIENCE-NAME', imageUrl: 'https://example.invalid/experience.png',
    timestamp: '2026-10-29', mallStarTomms: 4.6, mallStarTommsChange: 0,
    mallStarTommsNext: 4.7, mallStarTommsNextPct: 50, scoreRk: 46.136,
    scoreDsc: '良', mallStarDesc: '已超越40%同行', stplName: '母婴', normalFlag: true, delayData: null,
    ptHelpRate1m: 0.0323, ptHelpRate1mNextPctThreshold: null, ptHelpRate1mNextStarRkDesc: null,
    aprsIn3minRplyUsrRto1m: 0.5, aprsIn3minRplyUsrRto1mNextPctThreshold: 0.8,
    aprsIn3minRplyUsrRto1mNextStarRkDesc: 1,
    rfSignTime1m: 27.77, rfSignTime1mNextPctThreshold: 3.995, rfSignTime1mNextStarRkDesc: null,
    rfProcTime1m: null, rfProcTime1mNextPctThreshold: null, rfProcTime1mNextStarRkDesc: null,
    dsr3m: null, dsr3mNextPctThreshold: null, dsr3mNextStarRkDesc: null,
    posTypeRto1m: 0.9091, posTypeRto1mNextPctThreshold: 0.9444, posTypeRto1mNextStarRkDesc: null,
    seriousInferiorRto1m: 0.0013, seriousInferiorRto1mNextPctThreshold: null, seriousInferiorRto1mNextStarRkDesc: null,
    adjNfkAvgCfmSignTime1m: 2.04, adjNfkAvgCfmSignTime1mNextPctThreshold: null, adjNfkAvgCfmSignTime1mNextStarRkDesc: null,
    lgstMergeFine1m: 0.0194, lgstMergeFine1mNextPctThreshold: null, lgstMergeFine1mNextStarRkDesc: null,
    gmvRk: 22.24, gmvRkNextPctThreshold: 50, gmvRkNextStarRkDesc: null,
    isRps: false, isRequireRps: true, isRpsNextStarRkDesc: null,
    mallStarToc: 4.5, avgDescRevScrRcatePct3m: null, ptHelpRate1mRk: 52.92,
    ptHelpRate1mRkDesc: 1, ptHelpRate1m4p5Standard: 0, ptHelpRate1m5Standard: 0, ptHelpRate1mRkStage: 2,
    ...overrides,
  };
}

export function createExperienceFixtures() {
  const rows = ['2026-10-30', '2026-10-24'].map((date) => createUpstreamExperience({ pt: date }));
  return {
    'endpoints/experience.navigatorInfo.json': success(createUpstreamExperience()),
    'endpoints/experience.navigatorReadyDate.json': success('2026-10-30'),
    'endpoints/experience.navigatorList.json': success(rows),
  };
}

export function createUpstreamSaleQuality(overrides = {}) {
  return {
    statDate: '2026-10-30',
    sucRfOrdrCnt1d: 6,
    sucRfOrdrAmt1d: 120.5,
    rfSucRto1m: 0.185,
    qurfOrdCnt1m: 2,
    qurfOrdRto1m: 0.005,
    dsptRfSucOrdrCnt1m: 1,
    dsptRfSucRto1m: 0.0025,
    pltInvlOrdrCnt1m: 3,
    pltInvlOrdrRto1m: 0.0075,
    avgSucRfProcTime1m: 1.25,
    avgSlfSucRfProcTime1mMgr: 1.8,
    avgSlfSucRfProcTime1mMr: 0.04,
    bestSsslAvgSucRfProcTime1m: 0.08,
    passSsslAvgSucRfProcTime1m: 0.5,
    ssslAvgSucRfProcTime1mPct: 0.82,
    checkInsurancePunish: 0,
    freePunishOrder: null,
    checkRfPunish: 0,
    ...overrides,
  };
}

export function createUpstreamSaleQualityTopGoods(overrides = {}) {
  return {
    goodsId: 101,
    goodsName: 'Synthetic Tea',
    rfSucOrdrCnt1m: 24,
    rfSucOrdrAmt1m: 480.25,
    qltySucRfRto1m: 0.0042,
    dsptRfSucOrdrCnt1m: 1,
    dsptRfSucOrdrRto1m: 0.001,
    pltInvlOrdrCnt1m: 2,
    pltInvlOrdrRto1m: 0.008,
    hdThumbUrl: 'https://example.invalid/sale-quality-thumb.jpg',
    goodsStatus: 1,
    ...overrides,
  };
}

export function createSaleQualityFixtures() {
  const rows = ['2026-10-30', '2026-10-29', '2026-10-20'].map((statDate, index) =>
    createUpstreamSaleQuality({
      statDate,
      sucRfOrdrCnt1d: 6 - index,
      sucRfOrdrAmt1d: 120.5 - (index * 10),
    }));
  return {
    'endpoints/saleQuality.readyDate.json': success('2026-10-30'),
    'endpoints/saleQuality.detail.json': success(createUpstreamSaleQuality()),
    'endpoints/saleQuality.list.json': success(rows),
    'endpoints/saleQuality.topGoods.json': success([createUpstreamSaleQualityTopGoods()]),
  };
}

const rfreightSuccess = (result) => ({ success: true, errorCode: 1000, errorMsg: null, result });
const yuanVO = (value, unit = 'YUAN') => ({ unit, value, unitCode: 1 });

export function createUpstreamOrderInsurance(overrides = {}) {
  return {
    orderSn: 'SYN-PLAN-ORDER-1', sn: 'SYN-PLAN-ORDER-1-MI', batchSn: 'SYN-PLAN-BATCH-1', mallId: 'SYN-PLAN-MALL',
    uid: 'SYN-PLAN-UID', serviceAmountVO: yuanVO('1.11'), costVO: yuanVO('1.11'), status: 2,
    feeStatusDesc: '收费成功', displayStatus: 1, effectiveTime: 1762500000000, ineffectiveTime: 0,
    shippingTime: 1762490000000, isFree: false, hasDiscount: false, discount: null, insuranceMode: 1, ...overrides,
  };
}

export function createSyntheticPublishSource(overrides = {}) {
  return {
    goodsID: '123456',
    goodsName: 'Synthetic Cotton Tee',
    catID: 1003,
    catID1: 1001,
    catID2: 1002,
    catID3: 1003,
    price: '14.70',
    linePrice: '59',
    carousel: ['https://img.pddpic.com/carousel-1.jpg'],
    skuText: '颜色\n白色\n黑色',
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
      { name: '材质', values: ['棉'], refPid: '102', referenceId: '2' },
    ],
    properties: '',
    detailImgs: ['https://img.pddpic.com/detail-1.jpg'],
    ...overrides,
  };
}

export function createSyntheticPublishProperty(id, pid, refPid, name, valueTexts, {
  templateModuleId = 8001,
  required = true,
  important = false,
  controlType = 1,
  valueType = 0,
  chooseMaxNum = 1,
} = {}) {
  return {
    templateModuleId,
    id,
    pid,
    ref_pid: refPid,
    name_alias: name,
    required,
    is_important: important,
    control_type: controlType,
    value_type: valueType,
    choose_max_num: chooseMaxNum,
    values: Array.isArray(valueTexts)
      ? valueTexts.map((text, index) => ({ vid: (id * 10) + index + 1, value: text }))
      : undefined,
  };
}

export function createSyntheticPublishTemplate(properties = [
  createSyntheticPublishProperty(1001, 2001, '101', '面料俗称', ['棉']),
]) {
  return {
    id: 9001,
    modules: [
      {
        id: 8001,
        propertys: properties,
      },
    ],
  };
}

export function createPublishReadbackFixtures() {
  const initial = createSyntheticPublishTemplate();
  const values = [
    { vid: 31, value: '白色', spec_id: 41, group: { id: 1, name: '白系' } },
    { vid: 32, value: '黑色', spec_id: 42, group: { id: 2, name: '黑系' } },
  ];
  initial.spec_module = { id: 92008, properties: [{
    id: 671071, pid: 232, ref_pid: 843, name_alias: '颜色', spec_id: 8640, values,
  }] };
  const saved = structuredClone(initial);
  saved.modules[0].propertys[0].goods_properties = [{ vid: 10011, v_value: '棉' }];
  saved.modules[0].propertys.push({
    ...createSyntheticPublishProperty(1002, 2002, '102', '材质', ['棉']),
    goods_properties: [{ vid: 10021, v_value: '棉' }],
  });
  saved.spec_module.properties[0].goods_properties = values.map((entry, index) => ({
    p_unit: '', vid: entry.vid, v_value: entry.value, ref_pid: 843, parent_spec_id: 8640,
    spec_id: entry.spec_id, note: '', img_url: `https://img.pddpic.com/fixture-uploaded-${index + 1}.jpg`,
    group_vo: entry.group,
  }));
  return createPublishFixtures({
    'endpoints/goods.publish.template.json': { __sequence: [success(initial), success(saved)] },
    'endpoints/goods.publish.commit_detail.json': success({
      id: 7001, goods_id: 5001, goods_name: 'Synthetic Cotton Tee', cost_template_id: 3002,
      galleries: [
        { type: 1, url: 'https://img.pddpic.com/carousel-1.jpg' },
        { type: 2, url: 'https://img.pddpic.com/detail-1.jpg' },
      ],
      sku: [
        { spec: [{ spec_name: '白色' }], multi_price: 1470, price: 2580, quantity_delta: 10 },
        { spec: [{ spec_name: '黑色' }], multi_price: 1600, price: 2800, quantity_delta: 0 },
      ],
    }),
    'endpoints/goods.publish.query_decoration.json': success({
      floor_list: [{ type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/detail-1.jpg' }] }],
    }),
  });
}

export function createPublishFixtures(overrides = {}) {
  return {
    'goods-publish/source.json': createSyntheticPublishSource(),
    'goods-publish/category.json': {
      root: '服饰',
      cates: ['服饰', '女装', 'T恤'],
      cat_id: 1003,
      cat_ids: [1001, 1002, 1003, null],
      cats: ['服饰', '女装', 'T恤', null],
    },
    'endpoints/goods.publish.template.json': createSyntheticPublishTemplate(),
    'goods-publish/dynamic-template.json': {
      steps: [
        [createSyntheticPublishProperty(1002, 2002, '102', '材质', ['棉'])],
      ],
    },
    'endpoints/goods.publish.submit.json': { success: true, error_code: 1000000 },
    ...overrides,
  };
}

export function createAccounts(slugs = ['shop-a', 'shop-b']) {
  return slugs.map((slug, index) => ({
    slug, display_name: `Synthetic ${slug}`, identity: String(900001 + index),
    created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z',
    last_login_at: '2026-10-06T16:30:05.000Z', is_default: index === 0,
  }));
}

export function createProfitOrders(overrides = [{}]) {
  const now = Math.floor(Date.now() / 1000);
  const end = Math.floor((now + 8 * 3600) / 86400) * 86400 - 8 * 3600;
  return overrides.map((fields, index) => createUpstreamOrder({
    order_sn: `SYN-PROFIT-${index}`, confirm_time: end - 3600, order_time: end - 40 * 86400, pay_status: 2, ...fields,
  }));
}

export function createProfitFixtures({ orders = createProfitOrders(),
  entities = [{ goodsId: '101', goodsName: 'Tea', spend: 1, gmv: 24, impression: 10, click: 1 }], totalSpend = 1.5,
  insurance = [] } = {}) {
  return {
    'endpoints/orders.list.json': success({ totalItemNum: orders.length, pageItems: orders }),
    'endpoints/promo.entityReport.json': success({
      entityReportList: entities, totalSumReport: { spend: totalSpend, gmv: 24, impression: 10, click: 1 },
    }),
    'endpoints/experiencePlan.orderInsuranceList.json': rfreightSuccess({ total: insurance.length,
      orderInsurances: insurance }),
  };
}

export function receiptDiscount(name, desc, fen) {
  return { promotion_sn: 'SYN-PRIVATE-SN', source_type: 659, source_type_str: name, promo_desc: desc, number: 1,
    discount_amount: fen, mms_link_url: 'https://mms.pinduoduo.com/SYN-PRIVATE' };
}

export function receiptScene(scene, { avg, receipt, number, discounts = [] }) {
  return { consult_price_scene: scene, consult_price_scene_desc: '多件件实收最低场景', merge_promo_detail_list: discounts,
    promo_detail_list: [{ promotion_sn: 'SYN-PRIVATE-SN', discount_amount: avg }], discount_amount_desc: 'SYN-PRIVATE-DESC',
    avg_discount_amount: avg, promo_price_list: [receipt], ...(number === undefined ? {} : { number }),
    same_promo_price_any_number: number === undefined || number === 1 };
}

export function receiptSku(skuId, { spec = '合成规格', group = 2130, activity, scenes }) {
  return { sku_id: skuId, sku_spec: spec, thumb_url: 'https://img.pddpic.com/SYN-PRIVATE.jpeg', group_price: group,
    ...(activity === undefined ? {} : { activity_price_info: activity }), calculate_price_detail_list: scenes };
}

export function receiptGoods(goodsId, skus, { remain = 0, name = '合成商品' } = {}) {
  return { goods_id: goodsId, goods_name: name, thumb_url: 'https://img.pddpic.com/SYN-PRIVATE.jpeg',
    sold_quantity_for_thirty_days: 37, created_at: 1746347634, sku_promo_list: skus, remain_sku_num: remain,
    low_price_warn_sku_count: 0, red_line_price_warn_sku_count: 0, has_red_line_price: false,
    effect_promotion: { promotion_id: 'SYN-PRIVATE' } };
}

const priceSuccess = (result) => ({ success: true, error_code: 1000000, result });

export const receiptSuccess = (total, goods) => priceSuccess({ total, goods_price_info_list: goods });

function defaultReceiptGoods() {
  const fullReduce = receiptDiscount('全店满减活动', '满50减4', 170);
  const multiDiscounts = [receiptDiscount('全店满减活动', '满100减11', 1100), receiptDiscount('多件优惠', '2件9.5折', 400)];
  return [
    receiptGoods(101, [
      receiptSku(1001, { spec: '黑色-90', activity: {}, scenes: [
        receiptScene(7, { avg: 170, receipt: 1960, discounts: [fullReduce] }),
        receiptScene(8, { avg: 300, receipt: 1830, number: 5, discounts: multiDiscounts }),
      ] }),
      receiptSku(1002, { spec: '黑色-100', activity: { activity_price: 1790, activity_type: 43,
        activity_type_desc: '限量折扣', mms_link_url: 'https://mms.pinduoduo.com/SYN-PRIVATE' },
      scenes: [receiptScene(7, { avg: 0, receipt: 1790 })] }),
    ], { remain: 3 }),
    receiptGoods(102, [
      receiptSku(2001, { spec: '均码', group: 990, scenes: [
        receiptScene(8, { avg: 50, receipt: 940, number: 2, discounts: [receiptDiscount('多件优惠', '2件减1元', 100)] }),
        receiptScene(10, { avg: 99, receipt: 891, discounts: [receiptDiscount('非公开优惠', '合成文案', 99)] }),
      ] }),
    ]),
  ];
}

export function allCaliberReceiptGoods() {
  return [receiptGoods(101, [receiptSku(1001, { scenes: [
    receiptScene(10, { avg: 270, receipt: 1860, discounts: [receiptDiscount('非公开优惠', '合成文案', 270)] }),
    receiptScene(11, { avg: 420, receipt: 1710, number: 3, discounts: [receiptDiscount('多单立减', '合成立减', 1260)] }),
    receiptScene(7, { avg: 170, receipt: 1960 }),
  ] })])];
}

export const receiptExpandSuccess = (goodsId, skus, name = '合成商品') =>
  priceSuccess({ goods_id: goodsId, goods_name: name, sku_promo_list: skus });

function defaultReceiptExpansions() {
  return { 101: [1003, 1004, 1005].map((skuId) => receiptSku(skuId, { spec: `白色-${skuId}`,
    scenes: [receiptScene(7, { avg: 0, receipt: 2130 })] })) };
}

export function createGoodsReceiptFixtures({ total = 2, goods = defaultReceiptGoods(), pages = {},
  expansions = defaultReceiptExpansions() } = {}) {
  const fixtures = { 'endpoints/goodsPrice.list.json': receiptSuccess(total, goods) };
  for (const [page, list] of Object.entries(pages)) {
    fixtures[`endpoints/goodsPrice.list.page${page}.json`] = receiptSuccess(total, list);
  }
  for (const [goodsId, skus] of Object.entries(expansions)) {
    fixtures[`endpoints/goodsPrice.expand.${goodsId}.json`] = Array.isArray(skus)
      ? receiptExpandSuccess(Number(goodsId), skus) : skus;
  }
  return fixtures;
}

const trackSuccess = (result) => ({ success: true, error_code: '成功', result });
const saleBackSuccess = (result) => ({ success: true, error_code: '0', result });

export function createUpstreamForwardTrack({
  orderSn = 'SYN-ORDER-TRACK-1',
  shippingId = 85,
  shippingName = '中通快递',
  trackingNumber = 'SYN-FWD-TN-1',
  wideGotTime = '2026-11-18 15:00:00',
  traces = [
    {
      time: '2026-11-20 18:00:00',
      status: 'SIGN',
      info: '已签收，签收人：张三（代收），如有疑问请联系95554或13812345678',
      postman_contact: 'SYN-SHIPPING-PHONE',
    },
    {
      time: '2026-11-20 15:00:00',
      status: 'IN_CABINET',
      info: '快件已存入北京市朝阳区阳光小区3号楼丰巢快递柜，取件码998877，详情见 https://example.com/p',
    },
    {
      time: '2026-11-19 08:00:00',
      status: 'DEPARTURE',
      info: '【杭州转运中心】已发往【北京转运中心】',
    },
    {
      time: '2026-11-18 15:00:00',
      status: 'GOT',
      info: '【杭州市】已揽收，揽收员：李四 13987654321',
    },
  ],
} = {}) {
  return trackSuccess({
    orderSn,
    wideGotTime,
    waybillList: [
      {
        shippingId,
        shippingName,
        trackingNumber,
        shippingPhone: 'SYN-SHIPPING-PHONE',
      },
    ],
    inbound: null,
    queryAgain: false,
    traceList: traces,
  });
}

export function createUpstreamReverseTrack({
  shippingId = 85,
  shippingName = '中通快递',
  trackingNumber = 'SYN-REV-TN-1',
  traces = [
    {
      time: '2026-11-23 15:00:00',
      status: '',
      info: '快件已签收，签收人：王五，客服电话95554',
      postman_name: 'SYN-POSTMAN-NAME',
      postman_contact: 'SYN-POSTMAN-PHONE',
    },
    {
      time: '2026-11-22 10:00:00',
      status: 'ARRIVAL',
      info: '【义乌转运中心】已到达',
    },
    {
      time: '2026-11-21 18:00:00',
      status: '',
      info: '【北京市】快递员已揽收，联系电话：13700001111',
    },
  ],
} = {}) {
  return saleBackSuccess({
    shipping_id: shippingId,
    shipping_name: shippingName,
    tracking_number: trackingNumber,
    traces,
  });
}

export function createOrderTrackFixtures({
  orderSn = 'SYN-ORDER-TRACK-1',
  trackingNumber = 'SYN-REV-TN-1',
  shippingId = 85,
  forwardTrack = createUpstreamForwardTrack({ orderSn }),
  reverseTrack = createUpstreamReverseTrack({ shippingId, trackingNumber }),
  createdAt = Math.floor(Date.parse('2026-11-21T15:00:00+08:00') / 1000),
  closeTime = 0,
} = {}) {
  return {
    'endpoints/orders.detail.json': {
      success: true,
      result: createUpstreamOrderDetail({
        order_sn: orderSn,
        after_sales_id: '77001',
        after_sales_status: '待商家收货',
        after_sales_status_code: 11,
      }),
    },
    'endpoints/logistics.forwardTrack.json': forwardTrack,
    'endpoints/logistics.reverseTrack.json': reverseTrack,
    'endpoints/after_sales.list.json': success({
      total: 1,
      list: [
        {
          id: 77001,
          orderSn,
          goodsName: 'Tea',
          goodsSpec: '默认',
          goodsNumber: 1,
          afterSalesType: 2,
          afterSalesTypeName: '退货退款',
          afterSalesStatus: 11,
          afterSalesTitle: '等待商家收货',
          sellerAfterSalesShippingStatus: 1,
          sellerAfterSalesShippingStatusDesc: '已发货',
          afterSalesReasonCode: 1001,
          afterSalesReasonDesc: '7天无理由退货',
          refundAmount: 2350,
          orderAmount: 2350,
          receiveAmount: 2350,
          createdAt,
          closeTime,
          reverseShippingId: shippingId,
          reverseShippingName: '中通快递',
          reverseTrackingNumber: trackingNumber,
        },
      ],
    }),
    'endpoints/after_sales.params.json': success({
      reasonCodeParams: {
        consumer_subjective: [1001],
      },
    }),
  };
}

export function createSampleRawPublishTemplate({ includeGoodsProperties = true } = {}) {
  const fabric = {
    id: 671401,
    pid: 7,
    ref_pid: 321,
    name_alias: '重要 面料俗称',
    required: true,
    is_important: true,
    control_type: 1,
    value_type: 0,
    choose_max_num: 1,
    values: { content: [{ vid: 100, value: '棉' }] },
  };
  const ingredients = {
    id: 671428,
    pid: 16,
    ref_pid: 3292,
    name_alias: '材质成分',
    required: true,
    is_important: false,
    control_type: 18,
    value_type: 0,
    choose_max_num: 7,
    values: { content: [{ vid: 10571, value: '棉' }] },
  };
  const color = {
    id: 671071,
    pid: 232,
    ref_pid: 843,
    name_alias: '颜色分类',
    spec_id: 8640,
    required: true,
    choose_max_num: 50,
    values: [{ vid: 5001, value: '黑色', spec_id: 49751, group: { id: 1, name: '黑系' } }],
  };
  const size = {
    id: 671072,
    pid: 251,
    ref_pid: 951,
    name_alias: '参考分类',
    spec_id: 1445193069,
    required: true,
    choose_max_num: 50,
    values: [{ vid: 6001, value: '110', spec_id: 1445179317, group: { id: 15, name: '身高' } }],
  };
  if (includeGoodsProperties) {
    fabric.goods_properties = [{
      template_module_id: 92007, template_pid: 671401, pid: 7, ref_pid: 321, vid: 100, v_value: '棉',
    }];
    ingredients.goods_properties = [{
      template_module_id: 92007, template_pid: 671428, pid: 16, ref_pid: 3292, vid: 10571, v_value: '棉',
      table_info_vo: { table_value_list: [{ value: '100', unit: '%' }] },
    }];
    color.goods_properties = [{
      p_unit: '', vid: 5001, v_value: '黑色', ref_pid: 843, parent_spec_id: 8640, spec_id: 49751,
      note: '', img_url: 'https://img.pddpic.com/black-preview.jpg', group_vo: { id: 1, name: '黑系' },
    }];
    size.goods_properties = [{
      p_unit: 'cm', vid: 6001, v_value: '110', ref_pid: 951, parent_spec_id: 1445193069, spec_id: 1445179317,
      note: '身高', img_url: '', group_vo: { id: 15, name: '身高' },
    }];
  }
  return {
    success: true,
    errorCode: 0,
    result: {
      id: 63525,
      modules: [{ id: 92007, propertys: [fabric, ingredients] }],
      spec_module: { id: 92008, properties: [color, size] },
    },
  };
}

export function createSevenSpecDraftFixtures() {
  const fixtures = createDraftFixtures();
  const detail = fixtures['endpoints/goods.publish.commit_detail.json'].result;
  const template = fixtures['endpoints/goods.publish.template.json'].result;
  const [color, size] = template.spec_module.properties;
  color.goods_properties[0].note = '浅色';
  const sizes = [
    [90, 73596, 1445166768], [100, 73598, 1445174379], [110, 73600, 1445179317],
    [120, 73602, 1445167724], [130, 73604, 1445193071], [140, 73606, 1445161944],
  ];
  size.values = sizes.map(([value, vid, spec_id]) => ({
    vid, value: String(value), spec_id, group: { id: 15, name: '身高' },
  }));
  size.goods_properties = sizes.map(([value, vid, spec_id]) => ({
    p_unit: 'cm', vid, v_value: String(value), ref_pid: 951, parent_spec_id: 1445193069,
    spec_id, note: '身高', img_url: '', group_vo: { id: 15, name: '身高' },
  }));
  const base = detail.sku[0];
  detail.sku = sizes.map(([value, , specId], index) => ({
    ...base, id: 9001 + index, quantity_delta: 10 + index,
    spec: [{ ...base.spec[0] }, { ...base.spec[1], spec_id: specId, spec_name: String(value) }],
  }));
  detail.galleries.push({ type: 2, url: 'https://img.pddpic.com/SYN-PRIVATE-D2.jpg', width: 750, height: 1000 });
  template.modules[0].propertys.push({
    id: 671428, pid: 16, ref_pid: 3292, name_alias: '材质成分', control_type: 18,
    values: { content: [{ vid: 10571, value: '棉' }] },
    goods_properties: [{ vid: 10571, v_value: '棉', table_info_vo: { table_value_list: [{ value: '100', unit: '%' }] } }],
  });
  return fixtures;
}

export function createDraftFixtures(overrides = {}) {
  const goodsId = 5001;
  const commitId = 7001;
  const title = '纯棉儿童家居服套装';
  return {
    'endpoints/goods.draft.list.json': success({
      total: 1,
      list: [
        {
          id: commitId,
          goods_id: goodsId,
          goods_name: title,
          check_status: 0,
          cat_id: 15021,
          goods_sn: 'SYN-DRAFT-SN',
          out_goods_sn: '',
          updated_at: 1798047480,
          submit_time: 0,
          checked_time: 0,
          reject_comment: null,
          hd_thumb_url: 'https://img.pddpic.com/SYN-PRIVATE-THUMB.jpg',
          carousel_first_url: 'https://img.pddpic.com/SYN-PRIVATE-CAROUSEL.jpg',
        },
      ],
    }),
    'endpoints/goods.publish.commit_detail.json': success({
      id: commitId,
      goods_id: goodsId,
      goods_name: title,
      goods_desc: title,
      check_status: 0,
      cat_id: 15021,
      cat_ids: [14966, 14974, 15021, 0],
      cats: ['童装/婴儿装/亲子装', '儿童家居服', '家居服套装', null],
      cost_template_id: 3001,
      market_price: 5900,
      two_pieces_discount: 95,
      size_spec_id: 366250692,
      size_parent_spec_id: 1445193069,
      is_size_change_casually: 0,
      is_size_spec_sync_detail: 0,
      shipment_limit_second: 172800,
      goods_type: 1,
      is_refundable: 1,
      second_hand: 0,
      is_draft: false,
      is_pre_sale: 0,
      is_customs: 0,
      country_id: 0,
      origin_country_id: 0,
      processing_charges: null,
      processing_charges_type: null,
      community_group_buying: 0,
      groups: {
        single_price: 0,
        group_price: 0,
        carnival_price: null,
        customer_num: 2,
        buy_limit: 999999,
        order_limit: 999999,
        regular_limit: null,
        regular_limit_duration: null,
        min_num_of_order: null,
      },
      galleries: [
        { url: 'https://img.pddpic.com/SYN-PRIVATE-C1.jpg', type: 1, width: 800, height: 800 },
        { url: 'https://img.pddpic.com/SYN-PRIVATE-D1.jpg', type: 2, width: null, height: null },
      ],
      sku: [
        {
          id: 9001,
          price: 4880,
          multi_price: 4440,
          quantity: 0,
          quantity_delta: 10,
          limit_quantity: 999999,
          is_onsale: 1,
          pre_sale_time: 0,
          is_sku_group_pre_sale: 0,
          out_sku_sn: '',
          thumb_url: 'https://img.pddpic.com/SYN-PRIVATE-S1.jpg',
          weight: 0,
          spec: [
            { parent_id: 8640, parent_name: '颜色分类', spec_id: 49755, spec_name: '黄色' },
            { parent_id: 1445193069, parent_name: '参考分类', spec_id: 1445166768, spec_name: '90' },
          ],
        },
      ],
    }),
    'endpoints/goods.publish.query_decoration.json': success({
      floor_list: [
        { type: 'image', content_list: [{ url: 'https://img.pddpic.com/SYN-PRIVATE-D1.jpg' }] },
      ],
    }),
    'endpoints/goods.publish.template.json': {
      success: true,
      error_code: 1000000,
      result: {
        id: 63528,
        modules: [
          {
            id: 92013,
            propertys: [
              {
                id: 671110,
                pid: 7,
                ref_pid: 349,
                name_alias: '面料俗称',
                required: true,
                control_type: 1,
                values: { content: [{ vid: 10364, value: '棉' }] },
                goods_properties: [
                  {
                    template_module_id: 92013,
                    template_pid: 671110,
                    pid: 7,
                    ref_pid: 349,
                    vid: 10364,
                    value: '棉',
                    v_value: '棉',
                    content: '棉',
                    table_info_vo: null,
                  },
                ],
              },
            ],
          },
        ],
        spec_module: {
          id: 92014,
          properties: [
            {
              id: 671126,
              pid: 232,
              ref_pid: 843,
              name_alias: '颜色分类',
              spec_id: 8640,
              required: true,
              choose_max_num: 50,
              values: [{ vid: 60493, value: '黄色', spec_id: 49755, group: { id: 5, name: '黄色系' } }],
              goods_properties: [
                {
                  p_unit: '',
                  vid: 60493,
                  v_value: '黄色',
                  ref_pid: 843,
                  parent_spec_id: 8640,
                  spec_id: 49755,
                  note: '',
                  img_url: 'https://img.pddpic.com/SYN-PRIVATE-S1.jpg',
                  group_vo: { id: 5, name: '黄色系' },
                },
              ],
            },
            {
              id: 671127,
              pid: 251,
              ref_pid: 951,
              name_alias: '参考分类',
              spec_id: 1445193069,
              required: true,
              choose_max_num: 50,
              values: [{ vid: 73596, value: '90', spec_id: 1445166768, group: { id: 15, name: '身高' } }],
              goods_properties: [
                {
                  p_unit: '',
                  vid: 73596,
                  v_value: '90',
                  ref_pid: 951,
                  parent_spec_id: 1445193069,
                  spec_id: 1445166768,
                  note: '',
                  img_url: '',
                  group_vo: { id: 15, name: '身高' },
                },
              ],
            },
          ],
        },
      },
    },
    'endpoints/goods.publish.cost_template_list.json': {
      cost_template_list: [
        { cost_template_id: 3001, cost_template_name: '默认模板' },
        { cost_template_id: 3002, cost_template_name: '备用模板' },
      ],
    },
    'endpoints/goods.publish.edit_draft.json': { success: true, error_code: 1000000 },
    'endpoints/goods.publish.submit.json': { success: true, error_code: 1000000 },
    'endpoints/goods.draft.delete.json': success({ commit_deleted: 1 }),
    ...overrides,
  };
}
