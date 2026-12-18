import { lazyCommand } from '../lazy-command.js';
import { integerArg, preserveParseErrorCommand, withReportDays } from '../option-parsers.js';
import { TRAFFIC_REPORT } from '../../services/views/traffic.js';
import { CUSTOMER_SERVICE_REPORT } from '../../services/views/customer-service.js';
import { REVIEWS_REPORT } from '../../services/views/reviews.js';
import { EXPERIENCE_REPORT } from '../../services/views/experience.js';
import { AFTER_SALES_QUALITY_REPORT } from '../../services/views/sale-quality.js';

function registerServiceReports(diagnose, wireAction) {
  wireAction(withReportDays(diagnose.command('traffic').description('全店逐日流量与平台同行指标'), TRAFFIC_REPORT),
    'diagnose.traffic', lazyCommand(async () => (await import('../diagnose/report-commands.js')).DIAGNOSE_REPORT_HANDLERS.traffic));
  wireAction(
    withReportDays(diagnose.command('customer-service').description('多多客服人工回复数据与逐日趋势'), CUSTOMER_SERVICE_REPORT),
    'diagnose.customer-service', lazyCommand(async () => (await import('../diagnose/report-commands.js')).DIAGNOSE_REPORT_HANDLERS['customer-service'])
  );
  wireAction(
    withReportDays(diagnose.command('reviews').description('评价标签、问题类型与中差评汇总'), REVIEWS_REPORT),
    'diagnose.reviews', lazyCommand(async () => (await import('../diagnose/report-commands.js')).DIAGNOSE_REPORT_HANDLERS.reviews)
  );
}

export function register(program, wireAction) {
  const diagnose = program.command('diagnose').description('店铺数据统计');
  registerServiceReports(diagnose, wireAction);
  const shopCommand = diagnose.command('shop').description('店铺各维度数据汇总')
    .option('--compare', '启用环比对比')
    .option('--days <n>', '对比窗口天数', integerArg(1), 7);
  preserveParseErrorCommand(shopCommand);
  wireAction(
    shopCommand,
    'diagnose.shop',
    lazyCommand(async () => (await import('../diagnose/shop.js')).run)
  );
  wireAction(
    withReportDays(diagnose.command('experience').description('店铺综合体验星级与指标趋势'), EXPERIENCE_REPORT),
    'diagnose.experience',
    lazyCommand(async () => (await import('../diagnose/experience.js')).run)
  );
  wireAction(
    withReportDays(diagnose.command('after-sales').description('数据中心售后质量汇总、逐日趋势与高退款商品'), AFTER_SALES_QUALITY_REPORT),
    'diagnose.after-sales',
    lazyCommand(async () => (await import('../diagnose/report-commands.js')).DIAGNOSE_REPORT_HANDLERS['after-sales'])
  );
}
