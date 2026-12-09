export const DATA_STATUS_LABEL = Object.freeze({ full: '数据完整', partial: '数据不完整' });

export const DIMENSION_LABEL = Object.freeze({ orders: '订单', inventory: '库存', promo: '推广', after_sales: '售后' });

export const ORDER_SCOPE_LABEL = Object.freeze({
  all: '全部', pending_ship: '待发货', shipped: '已发货待收货', received: '已收货', after_sales: '售后处理中', refunded: '退款成功',
});

export const AFTER_SALES_STATUS_LABEL = Object.freeze({ 5: '退款成功', 10: '售后处理中', 11: '售后处理中' });

export const DATA_COMPLETENESS_LABEL = Object.freeze({
  full: '数据完整',
  no_promo: '数据完整（无推广数据）',
  empty: '无商品',
  partial: '数据不完整',
  partial_goods: '商品数据不完整',
  partial_sales: '销量数据不完整',
  partial_goods_sales: '商品与销量数据均不完整',
});

export const AUTH_VERDICT_LABEL = Object.freeze({
  verified: '已验证', rejected: '已失效', failed: '验证失败', indeterminate: '无法判定', not_configured: '未配置',
});

export const PASSWORD_RELOGIN_STATUS_LABEL = Object.freeze({
  available: '可用', awaiting_human: '等待人工', blocked: '已熔断',
});

export const PASSWORD_RELOGIN_REASON_LABEL = Object.freeze({
  sms: '短信验证', slider: '滑块验证', click: '点选验证', risk_confirm: '风控确认',
  unknown: '未识别的验证', wrong_password: '密码错误', account_locked: '账号被锁', takeover_timeout: '接管超时',
});

export function formatPasswordReloginStatus(summary) {
  if (!summary?.has_password) return null;
  const status = Object.hasOwn(PASSWORD_RELOGIN_STATUS_LABEL, summary.status)
    ? PASSWORD_RELOGIN_STATUS_LABEL[summary.status] : null;
  if (status == null || summary.status === 'available') return status;
  const reason = Object.hasOwn(PASSWORD_RELOGIN_REASON_LABEL, summary.reason)
    ? PASSWORD_RELOGIN_REASON_LABEL[summary.reason] : null;
  return reason ? `${status}：${reason}` : status;
}

export const AUTH_REASON_LABEL = Object.freeze({
  shop_read: '店铺信息读取成功',
  shop_identity: '店铺身份已确认',
  login_true: '登录接口确认已登录',
  login_false: '登录接口返回未登录',
  known_rejected: '此前已判定失效',
  auth_missing: '未找到登录态',
  identity_mismatch: '店铺绑定不一致',
  check_failed: '检查过程出错',
  network_error: '网络错误',
  tls_error: 'TLS 错误',
  http_status: 'HTTP 状态异常',
  response_shape: '响应格式异常',
  shop_identity_shape: '响应格式异常',
  shop_read_shape: '响应格式异常',
  request_timeout: '请求超时',
  deadline: '超出命令时限',
  cancelled: '已取消',
  response_too_large: '响应过大',
  invalid_json: '响应不是有效 JSON',
  response_error: '响应读取中断',
  response_aborted: '响应读取中断',
  shop_identity_rejected: '店铺接口拒绝',
  shop_read_rejected: '店铺接口拒绝',
  unknown: '原因未知',
});
