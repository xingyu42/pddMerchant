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
  submitExistingDraft,
  updateExistingDraft,
} from '../../src/services/goods-draft.js';
import { createDraftFixtures, createSevenSpecDraftFixtures } from '../fixtures/test-data.js';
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
  const detailKey = 'endpoints/goods.publish.commit_detail.json';
  const templateKey = 'endpoints/goods.publish.template.json';
  const update = { goodsId: '5001', commitId: '7001', title: '新标题', confirm: true };

  function prepareUpdate(before, after = structuredClone(before)) {
    const scenario = createDraftCtx(before);
    after[detailKey].result.goods_name = update.title;
    scenario.transport.queue(GOODS_PUBLISH_COMMIT_DETAIL.name, before[detailKey], after[detailKey]);
    scenario.transport.queue(GOODS_PUBLISH_TEMPLATE.name, before[templateKey], after[templateKey]);
    return scenario;
  }

  it('preserves all seven selections, six SKUs, material and both media types on a title edit', async () => {
    const before = createSevenSpecDraftFixtures();
    const after = structuredClone(before);
    after[detailKey].result.sku.reverse();
    after[detailKey].result.galleries[1].url += '?signature=changed';
    const { ctx, transport } = prepareUpdate(before, after);
    const result = await updateExistingDraft(ctx, update);
    assert.equal(result.meta.xhr_count, 5);
    assert.equal(result.data.result.verified, true);
    const payload = transport.calls.find(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT).payload;
    assert.equal(payload.skus.length, 6);
    assert.deepEqual(payload.gallery, before[detailKey].result.galleries.map(item => ({
      ...item, file_id: null, width: item.width ?? 0, height: item.height ?? 0,
    })));
    assert.deepEqual(payload.goods_properties[1].table_info_dto, { table_value_list: [{ value: '100', unit: '%' }] });
    const rows = before[templateKey].result.spec_module.properties.flatMap(prop => prop.goods_properties);
    assert.equal(rows.length, 7);
    assert.equal(payload.goods_properties.length, 9);
    rows.forEach((row, index) => {
      assert.deepEqual(Object.keys(row), ['p_unit', 'vid', 'v_value', 'ref_pid', 'parent_spec_id', 'spec_id', 'note', 'img_url', 'group_vo']);
      assert.deepEqual(payload.goods_properties[index + 2], {
        template_module_id: 92014, template_pid: index ? 671127 : 671126, pid: index ? 251 : 232,
        ref_pid: row.ref_pid, vid: row.vid, value: row.v_value, value_unit: row.p_unit,
        parent_spec_id: row.parent_spec_id, spec_id: row.spec_id, note: row.note,
        img_url: row.img_url, group_id: row.group_vo.id,
      });
    });
  });

  it.each([
    ['missing size', ({ sizes }) => sizes.pop(), 'spec_properties_dropped'],
    ['substituted size', ({ sizes }) => { sizes[5] = sizes[0]; }, 'spec_properties_missing'],
    ['preview', ({ color }) => { color.img_url = ''; }, 'spec_properties_mismatch'],
    ['note', ({ sizes }) => { sizes[0].note = ''; }, 'spec_properties_mismatch'],
    ['vid', ({ regular }) => { regular[0].goods_properties[0].vid++; }, 'regular_properties_mismatch'],
    ['material', ({ regular }) => { regular[1].goods_properties[0].table_info_vo.table_value_list[0].value = '90'; }, 'regular_properties_mismatch'],
    ['price', ({ sku }) => { sku[0].price++; }, 'sku_content_mismatch'],
    ['combination', ({ sku }) => { sku[2].spec = sku[0].spec; }, 'sku_content_mismatch'],
    ['duplicate detail', ({ galleries }) => { galleries[2] = galleries[1]; }, 'detail_gallery_mismatch'],
    ['missing carousel', ({ galleries }) => galleries.shift(), 'carousel_gallery_dropped'],
    ['invalid url', ({ galleries }) => { galleries[1].url = {}; }, 'gallery_invalid'],
  ])('rejects readback corruption of %s', async (_label, change, issue) => {
    const before = createSevenSpecDraftFixtures();
    const after = structuredClone(before);
    const template = after[templateKey].result;
    const [color, size] = template.spec_module.properties;
    change({ ...after[detailKey].result, regular: template.modules[0].propertys,
      color: color.goods_properties[0], sizes: size.goods_properties });
    const { ctx, transport } = prepareUpdate(before, after);
    await assert.rejects(updateExistingDraft(ctx, update), err => {
      assert.equal(err.code, 'E_BUSINESS');
      assert.deepEqual(err.detail.issues, [issue]);
      assert.equal(err.xhrCount, 5);
      assert.equal(err.xhrCount, transport.calls.length);
      assert.ok(!JSON.stringify(err.detail).includes('pddpic'));
      return true;
    });
  });

  it.each([
    ['parent_id', (d) => { delete d.sku[0].spec[0].parent_id; }],
    ['empty spec', (d) => { d.sku[0].spec = []; }],
    ['module id', (_, t) => { delete t.spec_module.id; }],
    ['single size', (_, t) => t.spec_module.properties[1].goods_properties.pop()],
    ['custom only', (_, t, p) => { p.custom_goods_properties = p.goods_properties; delete p.goods_properties; }],
    ['conflicting custom', (_, t, p) => { p.custom_goods_properties = [{ ...p.goods_properties[0], note: 'x' }]; }],
    ['duplicate custom', (_, t, p) => { p.custom_goods_properties = [p.goods_properties[0], p.goods_properties[0]]; }],
    ['unknown custom', (_, t, p) => { p.custom_goods_properties = { other: 1 }; }],
    ['group_vo without id', (_, t, p) => {
      const entry = { ...p.goods_properties[0], group_vo: { name: '未知分组' } };
      p.goods_properties[0] = entry;
      p.custom_goods_properties = [structuredClone(entry)];
    }],
    ['group_vo with zero id', (_, t, p) => {
      const entry = { ...p.goods_properties[0], group_vo: { id: 0 } };
      p.goods_properties[0] = entry;
      p.custom_goods_properties = [structuredClone(entry)];
    }],
    ['unknown mirrored field', (_, t, p) => {
      p.goods_properties[0].extra = 'unmapped';
      p.custom_goods_properties = [p.goods_properties[0]];
    }],
    ['file id', d => { d.galleries[0].file_id = '123'; }],
    ['empty url', d => { d.galleries[1].url = ' '; }],
  ])('blocks unsafe %s before edit', async (_label, change) => {
    const before = createSevenSpecDraftFixtures();
    const template = before[templateKey].result;
    change(before[detailKey].result, template, template.spec_module.properties[1]);
    const { ctx, transport } = createDraftCtx(before);
    await assert.rejects(updateExistingDraft(ctx, update), { code: 'E_BUSINESS', xhrCount: 2 });
    assert.equal(transport.calls.some(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT), false);
  });

  it('blocks unsupported gallery types before edit', async () => {
    for (const type of [6, 9, '', false, -1, 0, 1.5, 'NaN']) {
      const before = createSevenSpecDraftFixtures();
      before[detailKey].result.galleries[1].type = type;
      const { ctx, transport } = createDraftCtx(before);
      await assert.rejects(updateExistingDraft(ctx, update), { code: 'E_BUSINESS', xhrCount: 2 });
      assert.equal(transport.calls.some(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT), false);
    }
  });

  it('allows a covered custom mirror and null carousel type', async () => {
    const before = createDraftFixtures();
    const color = before[templateKey].result.spec_module.properties[0];
    color.custom_goods_properties = structuredClone(color.goods_properties);
    before[detailKey].result.galleries[0].type = null;
    const { ctx, transport } = prepareUpdate(before);
    await updateExistingDraft(ctx, update);
    assert.equal(transport.calls.find(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT).payload.goods_properties.length, 3);
  });

  it('round-trips a custom color with vid: 0 and group_vo: {} mirrored in custom_goods_properties', async () => {
    const before = createDraftFixtures();
    const color = before[templateKey].result.spec_module.properties[0];
    const customEntry = {
      ...color.goods_properties[0],
      vid: 0,
      group_vo: {},
    };
    color.goods_properties = [customEntry];
    color.custom_goods_properties = [structuredClone(customEntry)];
    const { ctx, transport } = prepareUpdate(before);
    const result = await updateExistingDraft(ctx, update);
    assert.equal(result.data.result.verified, true);
    const editPayload = transport.calls.find(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT).payload;
    const colorSpecPayload = editPayload.goods_properties.find(entry => entry.spec_id === customEntry.spec_id);
    assert.equal(colorSpecPayload.vid, null);
    assert.equal(Object.hasOwn(colorSpecPayload, 'group_id'), false);
  });

  it('allows an ordinary single SKU without specifications', async () => {
    const before = createDraftFixtures();
    delete before[templateKey].result.spec_module;
    const detail = before[detailKey].result;
    detail.sku[0].spec = [];
    delete detail.size_parent_spec_id;
    delete detail.size_spec_id;
    const result = await updateExistingDraft(prepareUpdate(before).ctx, update);
    assert.equal(result.data.result.verified, true);
  });

  it.each(['goods_id', 'goods_commit_id', 'id'])('checks target %s before and after edit', async field => {
    for (const stage of ['before', 'after']) {
      const before = createDraftFixtures();
      const after = structuredClone(before);
      (stage === 'before' ? before : after)[detailKey].result[field] = 999;
      const { ctx, transport } = prepareUpdate(before, after);
      await assert.rejects(updateExistingDraft(ctx, update), {
        code: 'E_BUSINESS', xhrCount: stage === 'before' ? 1 : 4, detail: { issue: 'draft_target_mismatch' },
      });
      assert.equal(transport.calls.some(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT), stage === 'after');
    }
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
          && err.xhrCount === 1
          && err.detail?.title_width === 74,
      );
    }
    assert.equal(overlong.transport.calls.filter((c) => c.spec === GOODS_PUBLISH_SUBMIT).length, 0);

    const loginRedirect = createDraftCtx({}, { pageUrl: 'https://mms.pinduoduo.com/login/' });
    await assert.rejects(
      () => submitExistingDraft(loginRedirect.ctx, { goodsId: '5001', commitId: '7001', confirm: true }),
      { code: 'E_AUTH_EXPIRED', xhrCount: 1 },
    );
    assert.equal(loginRedirect.transport.calls.filter((c) => c.spec === GOODS_PUBLISH_SUBMIT).length, 0);
  });

  it('counts only detail when the throttle cancels before submission', async () => {
    const { ctx, transport } = createDraftCtx();
    ctx.runtime.mode = 'live';
    ctx.runtime.clock.sleep = async () => { throw new PddCliError({ code: 'E_ABORTED', message: 'cancelled' }); };
    await assert.rejects(submitExistingDraft(ctx, update), { code: 'E_ABORTED', xhrCount: 1 });
    assert.deepEqual(transport.calls.map(call => call.spec), [GOODS_PUBLISH_COMMIT_DETAIL]);
  });

  it('excludes an aborted endpoint limiter wait and counts retries actually sent', async () => {
    const { ctx, transport } = createDraftCtx();
    const limiter = {
      async acquire(name) {
        if (name === GOODS_PUBLISH_SUBMIT.name) throw new PddCliError({ code: 'E_ABORTED', message: 'cancelled' });
        return { waitMs: 0 };
      },
    };
    ctx.client = createTestCtx({ transport, limiter, clock: ctx.runtime.clock }).client;
    transport.queue(GOODS_PUBLISH_COMMIT_DETAIL.name, { status: 429, raw: {} });
    await assert.rejects(submitExistingDraft(ctx, update), { code: 'E_ABORTED', xhrCount: 2 });
    assert.deepEqual(transport.calls.map(call => call.spec), [GOODS_PUBLISH_COMMIT_DETAIL, GOODS_PUBLISH_COMMIT_DETAIL]);
  });

  it.each([[GOODS_PUBLISH_COMMIT_DETAIL, 4], [GOODS_PUBLISH_TEMPLATE, 5]])(
    'counts failed post-edit readback at $0.name', async (endpoint, count) => {
      const { ctx, transport } = createDraftCtx();
      transport.queue(endpoint.name, transport.responses[endpoint.name],
        new PddCliError({ code: 'E_NETWORK', message: 'readback failed' }));
      await assert.rejects(updateExistingDraft(ctx, update), { code: 'E_NETWORK', xhrCount: count });
      assert.equal(transport.calls.length, count);
    },
  );

  it('counts the sent request on post-submit login redirect', async () => {
    const { ctx, transport } = createDraftCtx();
    transport.set(GOODS_PUBLISH_SUBMIT.name, () => {
      ctx.page.url = () => 'https://mms.pinduoduo.com/login';
      return { success: true };
    });
    await assert.rejects(submitExistingDraft(ctx, update), err => err.code === 'E_AUTH_EXPIRED'
      && err.detail.submit_request_sent && err.xhrCount === 2 && err.xhrCount === transport.calls.length);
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
    const updatedDetail = {
      ...baseDetail,
      result: { ...baseDetail.result, goods_name: nextTitle, cost_template_id: 3002 },
    };
    transport.queue(GOODS_PUBLISH_COMMIT_DETAIL.name, baseDetail, baseDetail, updatedDetail);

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
    assert.equal(editPayload.gallery.length, 2);
    assert.equal(editPayload.gallery[0].type, 1);
    assert.equal(editPayload.gallery[1].type, 2);
    assert.equal(editPayload.goods_properties.length, 3);
    assert.equal(editPayload.goods_properties[0].vid, 10364);
    assert.deepEqual(editPayload.goods_properties[1], {
      template_module_id: 92014,
      template_pid: 671126,
      pid: 232,
      ref_pid: 843,
      vid: 60493,
      value: '黄色',
      value_unit: '',
      parent_spec_id: 8640,
      spec_id: 49755,
      note: '',
      img_url: 'https://img.pddpic.com/SYN-PRIVATE-S1.jpg',
      group_id: 5,
    });
    assert.deepEqual(editPayload.goods_properties[2], {
      template_module_id: 92014,
      template_pid: 671127,
      pid: 251,
      ref_pid: 951,
      vid: 73596,
      value: '90',
      value_unit: '',
      parent_spec_id: 1445193069,
      spec_id: 1445166768,
      note: '',
      img_url: '',
      group_id: 15,
    });
    assert.equal(editPayload.skus[0].price_in_yuan, '48.80');
    assert.equal(editPayload.skus[0].multi_price_in_yuan, '44.40');
    assert.equal(editPayload.groups.community_group_buying, 0);
    assert.equal(transport.calls.filter((c) => c.spec === GOODS_PUBLISH_COST_TEMPLATE_LIST).length, 1);
    assert.equal(transport.calls.filter((c) => c.spec === GOODS_PUBLISH_TEMPLATE).length, 2);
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
