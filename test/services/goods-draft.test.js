import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GOODS_DRAFT_DELETE, GOODS_DRAFT_LIST } from '../../src/adapter/endpoints/goods-draft.js';
import {
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_SUBMIT,
  GOODS_PUBLISH_TEMPLATE,
} from '../../src/adapter/endpoints/goods-publish.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import {
  deleteExistingDraft,
  getDraftDetailView,
  listDraftsView,
  measureDraftTitleWidth,
  submitExistingDraft,
  updateExistingDraft,
} from '../../src/services/goods-draft.js';
import { createDraftFixtures } from '../fixtures/test-data.js';
import { createMemoryEndpointTransport, createTestCtx } from '../helpers/test-ctx.js';

function createDraftCtx(overrides = {}, { pageUrl = 'https://mms.pinduoduo.com/home/' } = {}) {
  const fixtures = createDraftFixtures(overrides);
  const responses = Object.fromEntries(
    Object.entries(fixtures).map(([key, value]) => [key.replace(/^endpoints\/|\.json$/g, ''), value]),
  );
  const transport = createMemoryEndpointTransport({ responses });
  const base = createTestCtx({ transport });
  const page = {
    url: () => pageUrl,
    locator: () => { throw new Error('DOM locator must not be called'); },
    evaluate: () => { throw new Error('DOM evaluate must not be called'); },
  };
  return {
    transport,
    ctx: {
      ...base,
      page,
      mallCtx: { activeId: '900001' },
      runtime: { mode: 'fixture', clock: { now: () => 1798047480000, sleep: async () => {} } },
    },
  };
}

describe('goods-draft service', () => {
  it('measures title width with ASCII=1 and non-ASCII=2 matching real 1045974221952 rejection', () => {
    assert.equal(measureDraftTitleWidth('abc123'), 6);
    assert.equal(measureDraftTitleWidth('纯棉儿童家居服套装'), 18);
    assert.equal(
      measureDraftTitleWidth('【1963人收藏】女童睡衣套装2026新款保暖法兰绒休闲空调服家居服儿童珊瑚绒两件'),
      74,
    );
  });

  it('lists drafts and strips raw image URLs', async () => {
    const { ctx } = createDraftCtx();
    const res = await listDraftsView(ctx, { page: 1, size: 10 });
    assert.equal(res.meta.xhr_count, 1);
    assert.equal(res.data.total, 1);
    assert.equal(res.data.items[0].goods_commit_id, '7001');
    assert.equal(JSON.stringify(res.data).includes('pddpic.com'), false);
  });

  it('rejects missing or ambiguous drafts when --commit-id is omitted', async () => {
    const empty = createDraftCtx({
      'endpoints/goods.draft.list.json': { success: true, error_code: 0, result: { total: 0, list: [] } },
    });
    await assert.rejects(
      () => getDraftDetailView(empty.ctx, { goodsId: '5001' }),
      (err) => err instanceof PddCliError && err.code === 'E_NOT_FOUND' && err.exitCode === ExitCodes.BUSINESS,
    );

    const ambiguous = createDraftCtx({
      'endpoints/goods.draft.list.json': {
        success: true,
        error_code: 0,
        result: {
          total: 2,
          list: [
            { id: 7001, goods_id: 5001, goods_name: 'A', check_status: 0, cat_id: 15021 },
            { id: 7002, goods_id: 5001, goods_name: 'B', check_status: 0, cat_id: 15021 },
          ],
        },
      },
    });
    await assert.rejects(
      () => getDraftDetailView(ambiguous.ctx, { goodsId: '5001' }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'ambiguous_draft'
        && err.detail?.commit_ids.length === 2,
    );
  });

  it('degrades transient decoration read errors while rethrowing fatal auth errors', async () => {
    const transient = createDraftCtx();
    transient.transport.set(GOODS_PUBLISH_QUERY_DECORATION.name, () => {
      throw new PddCliError({ code: 'E_NETWORK', message: 'boom', exitCode: ExitCodes.NETWORK });
    });
    const ok = await getDraftDetailView(transient.ctx, { goodsId: '5001', commitId: '7001' });
    assert.equal(ok.data.decoration_floor_count, null);
    assert.equal(ok.meta.xhr_count, 2);

    const fatal = createDraftCtx();
    fatal.transport.set(GOODS_PUBLISH_QUERY_DECORATION.name, () => {
      throw new PddCliError({ code: 'E_AUTH_EXPIRED', message: 'expired', exitCode: ExitCodes.AUTH });
    });
    await assert.rejects(
      () => getDraftDetailView(fatal.ctx, { goodsId: '5001', commitId: '7001' }),
      { code: 'E_AUTH_EXPIRED' },
    );
  });

  it('pre-flight blocks overlong titles and login redirects on both dry-run and --confirm submit', async () => {
    const longTitle = '【1963人收藏】女童睡衣套装2026新款保暖法兰绒休闲空调服家居服儿童珊瑚绒两件';
    const baseDetail = createDraftFixtures()['endpoints/goods.publish.commit_detail.json'];
    const overlong = createDraftCtx({
      'endpoints/goods.publish.commit_detail.json': {
        ...baseDetail,
        result: { ...baseDetail.result, goods_name: longTitle },
      },
    });
    for (const confirm of [false, true]) {
      await assert.rejects(
        () => submitExistingDraft(overlong.ctx, { goodsId: '5001', commitId: '7001', confirm }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.issue === 'title_too_long'
          && err.detail?.title_width === 74,
      );
    }
    assert.equal(overlong.transport.calls.filter((c) => c.spec === GOODS_PUBLISH_SUBMIT).length, 0);

    const loginRedirect = createDraftCtx({}, { pageUrl: 'https://mms.pinduoduo.com/login/' });
    await assert.rejects(
      () => submitExistingDraft(loginRedirect.ctx, { goodsId: '5001', commitId: '7001', confirm: true }),
      { code: 'E_AUTH_EXPIRED' },
    );
    assert.equal(loginRedirect.transport.calls.filter((c) => c.spec === GOODS_PUBLISH_SUBMIT).length, 0);
  });

  it('submits and deletes only when --confirm is set', async () => {
    const s = createDraftCtx();
    const drySubmit = await submitExistingDraft(s.ctx, { goodsId: '5001', commitId: '7001', confirm: false });
    assert.equal(drySubmit.data.dry_run, true);
    assert.equal(drySubmit.meta.xhr_count, 1);
    assert.equal(s.transport.calls.filter((c) => c.spec === GOODS_PUBLISH_SUBMIT).length, 0);

    const realSubmit = await submitExistingDraft(s.ctx, { goodsId: '5001', commitId: '7001', confirm: true });
    assert.equal(realSubmit.data.dry_run, false);
    assert.equal(realSubmit.data.result.success, true);
    assert.equal(realSubmit.meta.xhr_count, 2);

    const d = createDraftCtx();
    const dryDel = await deleteExistingDraft(d.ctx, { goodsId: '5001', commitId: '7001', confirm: false });
    assert.equal(dryDel.data.dry_run, true);
    assert.equal(d.transport.calls.filter((c) => c.spec === GOODS_DRAFT_DELETE).length, 0);

    const realDel = await deleteExistingDraft(d.ctx, { goodsId: '5001', commitId: '7001', confirm: true });
    assert.equal(realDel.data.dry_run, false);
    assert.deepEqual(realDel.data.result, { success: true, commit_deleted: 1 });
    assert.deepEqual(
      d.transport.calls.find((c) => c.spec === GOODS_DRAFT_DELETE).params,
      { goods_commit_id: '7001', goods_id: '5001' },
    );
  });

  it('reconstructs full action/edit payload on draft update preserving properties, SKUs, discount, and size chart', async () => {
    const { ctx, transport } = createDraftCtx();
    const nextTitle = '女童睡衣套装2026新款保暖法兰绒家居服';
    const baseDetail = createDraftFixtures()['endpoints/goods.publish.commit_detail.json'];
    transport.set(GOODS_PUBLISH_COMMIT_DETAIL.name, (params, callIndex) => {
      const calls = transport.calls.filter((c) => c.spec === GOODS_PUBLISH_COMMIT_DETAIL).length;
      if (calls >= 2) {
        return {
          ...baseDetail,
          result: { ...baseDetail.result, goods_name: nextTitle, cost_template_id: 3002 },
        };
      }
      return baseDetail;
    });

    const dry = await updateExistingDraft(ctx, {
      goodsId: '5001',
      commitId: '7001',
      title: nextTitle,
      costTemplateId: '3002',
      confirm: false,
    });
    assert.equal(dry.data.dry_run, true);
    assert.equal(transport.calls.filter((c) => c.spec === GOODS_PUBLISH_EDIT_DRAFT).length, 0);

    transport.calls.length = 0;
    const saved = await updateExistingDraft(ctx, {
      goodsId: '5001',
      commitId: '7001',
      title: nextTitle,
      costTemplateId: '3002',
      confirm: true,
    });
    assert.equal(saved.data.dry_run, false);
    assert.equal(saved.data.result.verified, true);
    assert.deepEqual(saved.data.changed_fields, ['标题', '运费模板']);

    const editPayload = transport.calls.find((c) => c.spec === GOODS_PUBLISH_EDIT_DRAFT).params.payload;
    assert.equal(editPayload.goods_name, nextTitle);
    assert.equal(editPayload.cost_template_id, 3002);
    assert.equal(editPayload.two_pieces_discount, 95);
    assert.equal(editPayload.size_spec_id, 366250692);
    assert.equal(editPayload.size_parent_spec_id, 1445193069);
    assert.equal(editPayload.market_price_in_yuan, '59.00');
    assert.equal(editPayload.gallery.length, 1);
    assert.equal(editPayload.gallery[0].type, 1);
    assert.equal(editPayload.goods_properties.length, 1);
    assert.equal(editPayload.goods_properties[0].vid, 10364);
    assert.equal(editPayload.skus[0].price_in_yuan, '48.80');
    assert.equal(editPayload.skus[0].multi_price_in_yuan, '44.40');
    assert.equal(editPayload.groups.community_group_buying, 0);
    assert.equal(transport.calls.filter((c) => c.spec === GOODS_PUBLISH_COST_TEMPLATE_LIST).length, 1);
    assert.equal(transport.calls.filter((c) => c.spec === GOODS_PUBLISH_TEMPLATE).length, 1);
    assert.equal(transport.calls.filter((c) => c.spec === GOODS_DRAFT_LIST).length, 0);
  });

  it('rejects draft update when no fields, invalid cost template, or post-edit readback mismatch', async () => {
    const emptyArgs = createDraftCtx();
    await assert.rejects(
      () => updateExistingDraft(emptyArgs.ctx, { goodsId: '5001', commitId: '7001', confirm: true }),
      { code: 'E_USAGE' },
    );

    const badTpl = createDraftCtx();
    await assert.rejects(
      () => updateExistingDraft(badTpl.ctx, { goodsId: '5001', commitId: '7001', costTemplateId: '9999', confirm: true }),
      { code: 'E_USAGE' },
    );

    const mismatch = createDraftCtx();
    await assert.rejects(
      () => updateExistingDraft(mismatch.ctx, { goodsId: '5001', commitId: '7001', title: '更新后的标题', confirm: true }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'draft_update_verification_failed',
    );
  });
});
