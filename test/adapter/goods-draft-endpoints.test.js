import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GOODS_DRAFT_DELETE, GOODS_DRAFT_LIST } from '../../src/adapter/endpoints/goods-draft.js';
import { PDD_HOME } from '../../src/adapter/auth-state.js';
import { PddCliError } from '../../src/infra/errors.js';

describe('goods-draft endpoint contracts', () => {
  it('declares page-api on PDD_HOME and readOnly: false to bypass session-read-cache', () => {
    for (const spec of [GOODS_DRAFT_LIST, GOODS_DRAFT_DELETE]) {
      assert.equal(spec.strategy, 'page-api');
      assert.equal(spec.method, 'POST');
      assert.equal(spec.readOnly, false);
      assert.deepEqual(spec.nav, { url: PDD_HOME });
    }
  });

  it('builds commit/list offset pagination and optional goods_id filter (including big-int string)', () => {
    assert.deepEqual(GOODS_DRAFT_LIST.buildPayload({}), {
      check_status: 0,
      start: 0,
      length: 20,
    });
    assert.deepEqual(GOODS_DRAFT_LIST.buildPayload({ page: 3, size: 10, goods_id: '1045974221952' }), {
      check_status: 0,
      start: 20,
      length: 10,
      goods_id: 1045974221952,
    });
    assert.deepEqual(GOODS_DRAFT_LIST.buildPayload({ goods_id: '1042058493807123456' }), {
      check_status: 0,
      start: 0,
      length: 20,
      goods_id: '1042058493807123456',
    });
  });

  it('normalizes commit/list while dropping media URLs and rejecting malformed shapes', () => {
    const normalized = GOODS_DRAFT_LIST.normalize({
      success: true,
      error_code: 0,
      result: {
        total: 1,
        list: [
          {
            id: 209499894252,
            goods_id: 1045974221952,
            goods_name: '童装套装',
            check_status: 0,
            cat_id: 15021,
            updated_at: 1798047480,
            submit_time: 0,
            checked_time: 0,
            reject_comment: null,
            hd_thumb_url: 'https://img.pddpic.com/secret.jpg',
            carousel_first_url: 'https://img.pddpic.com/secret2.jpg',
          },
        ],
      },
    });
    assert.equal(normalized.total, 1);
    assert.deepEqual(normalized.drafts[0], {
      goods_commit_id: '209499894252',
      goods_id: '1045974221952',
      goods_name: '童装套装',
      check_status: 0,
      cat_id: '15021',
      goods_sn: null,
      out_goods_sn: '',
      updated_at: 1798047480,
      submit_time: null,
      checked_time: null,
      reject_comment: null,
    });
    assert.throws(
      () => GOODS_DRAFT_LIST.normalize({ success: true, result: { total: 1 } }),
      (err) => err instanceof PddCliError && err.code === 'E_NETWORK',
    );
  });

  it('requires both goods_commit_id and goods_id for commit/delete to prevent upstream 500', () => {
    assert.deepEqual(
      GOODS_DRAFT_DELETE.buildPayload({ goods_commit_id: '209499894252', goods_id: '1045974221952' }),
      { goods_commit_id: 209499894252, goods_id: 1045974221952 },
    );
    assert.deepEqual(
      GOODS_DRAFT_DELETE.buildPayload({ goods_commit_id: '90071992547409931', goods_id: '1045974221952' }),
      { goods_commit_id: '90071992547409931', goods_id: 1045974221952 },
    );
    assert.throws(
      () => GOODS_DRAFT_DELETE.buildPayload({ goods_commit_id: '209499894252' }),
      (err) => err instanceof PddCliError && err.code === 'E_USAGE',
    );
    assert.throws(
      () => GOODS_DRAFT_DELETE.buildPayload({ goods_id: '1045974221952' }),
      (err) => err instanceof PddCliError && err.code === 'E_USAGE',
    );
    assert.deepEqual(
      GOODS_DRAFT_DELETE.normalize({ success: true, error_code: 0, result: { commit_deleted: 1 } }),
      { success: true, raw: { success: true, error_code: 0, result: { commit_deleted: 1 } }, commit_deleted: 1 },
    );
  });
});
