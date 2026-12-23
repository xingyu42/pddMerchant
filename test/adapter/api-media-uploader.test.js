import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  CAROUSEL_MAX_COUNT,
  DETAIL_MAX_COUNT,
  truncateImageUrls,
  uploadImageBatch,
  uploadCarouselViaApi,
  uploadDetailViaApi,
  uploadSkuPreviewsViaApi,
} from '../../src/adapter/goods-publish/api-media-uploader.js';
import { GOODS_PUBLISH_UPLOAD_SIGNATURE } from '../../src/adapter/endpoints/goods-publish.js';
import { downloadImagesToTemp } from '../../src/adapter/goods-publish/image-handler.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';

const TINY_PNG = await sharp({
  create: { width: 2, height: 2, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
}).png().toBuffer();
const FAKE_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function createFakeDownload(entries, { warnings = [] } = {}) {
  const dir = join(tmpdir(), `pdd-api-media-test-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const filePaths = [];
  for (const entry of entries) {
    const filePath = join(dir, entry.name);
    writeFileSync(filePath, entry.bytes ?? TINY_PNG);
    filePaths.push(filePath);
  }
  const cleanup = vi.fn(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, filePaths, warnings, cleanup };
}

describe('api-media-uploader', () => {
  it.each([
    ['E_RATE_LIMIT', ExitCodes.RATE_LIMIT],
    ['E_AUTH_EXPIRED', ExitCodes.AUTH],
  ])('preserves %s from SKU preview signing and cleans up files', async (code, exitCode) => {
    const fake = createFakeDownload([{ name: '0.jpg' }]);
    const error = new PddCliError({ code, exitCode, message: 'signature request failed' });
    await assert.rejects(
      uploadSkuPreviewsViaApi([{ merchantColor: '白色', sourceImageUrl: 'https://example.invalid/a.jpg' }], {
        downloadImagesImpl: async () => fake,
        getSignature: async () => { throw error; },
      }),
      (err) => err === error,
    );
    assert.equal(fake.cleanup.mock.calls.length, 1);
  });

  it('fetches a fresh single-use upload signature per file via runEndpoint, rejects signature reuse, preserves order, supports imageTransform, and cleans up temp files', async () => {
    const fake = createFakeDownload([
      { name: '2.jpg', bytes: TINY_PNG },
      { name: '0.jpg', bytes: FAKE_JPG },
    ]);
    const calls = [];
    let sigSeq = 0;
    const usedSignatures = new Set();
    const client = {
      call: vi.fn(async (spec, params) => {
        assert.equal(spec, GOODS_PUBLISH_UPLOAD_SIGNATURE);
        assert.deepEqual(params, { bucket_tag: 'mms-material-img' });
        sigSeq += 1;
        return { signature: `SECRET_SIGN_${sigSeq}` };
      }),
    };
    const fetchImpl = vi.fn(async (url, init) => {
      assert.equal(url, 'https://file.pinduoduo.com/v3/store_image');
      assert.equal(init.method, 'POST');
      const sign = init.body.get('upload_sign');
      // Enforce PDD live behavior: upload_sign is strictly single-use
      if (usedSignatures.has(sign)) {
        return { ok: false, status: 400, json: async () => ({ error_msg: 'signature already used' }) };
      }
      usedSignatures.add(sign);
      const file = init.body.get('image');
      calls.push({ name: file.name, type: file.type, size: file.size, sign });
      const idx = calls.length;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: `https://img.pddpic.com/uploaded-${idx}.jpg`,
          width: 750,
          height: 800,
        }),
      };
    });
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await uploadImageBatch({
      urls: [
        'https://img.pddpic.com/src-0.jpg?secret=U0',
        'https://img.pddpic.com/src-1.jpg?secret=U1',
        'https://img.pddpic.com/src-2.jpg?secret=U2',
      ],
      allowPartial: true,
      client,
      fetchImpl,
      downloadImagesImpl: async () => ({
        filePaths: fake.filePaths,
        warnings: ['image_download_failed:1'],
        cleanup: fake.cleanup,
      }),
      log,
    });

    assert.equal(client.call.mock.calls.length, 2);
    assert.deepEqual(calls.map((c) => c.sign), ['SECRET_SIGN_1', 'SECRET_SIGN_2']);
    assert.deepEqual(result.uploaded, [
      { sourceIndex: 0, url: 'https://img.pddpic.com/uploaded-1.jpg', width: 750, height: 800 },
      { sourceIndex: 2, url: 'https://img.pddpic.com/uploaded-2.jpg', width: 750, height: 800 },
    ]);
    assert.deepEqual(calls.map((c) => c.type), ['image/jpeg', 'image/png']);
    assert.equal(fake.cleanup.mock.calls.length, 1);
    assert.equal(existsSync(fake.dir), false);

    const logPayload = JSON.stringify(log.info.mock.calls);
    assert.equal(logPayload.includes('SECRET_SIGN_'), false);
    assert.equal(logPayload.includes('pddpic.com'), false);

    const transformFake = createFakeDownload([{ name: '0.jpg', bytes: TINY_PNG }]);
    let transformedMime = '';
    await uploadImageBatch({
      urls: ['https://img.pddpic.com/src-0.png'],
      imageTransform: true,
      getSignature: async () => 'SIGN_TRANSFORM',
      downloadImagesImpl: async () => ({
        filePaths: transformFake.filePaths,
        warnings: [],
        cleanup: transformFake.cleanup,
      }),
      fetchImpl: async (_url, init) => {
        transformedMime = init.body.get('image').type;
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: 'https://img.pddpic.com/tx.jpg', width: 1, height: 1 }),
        };
      },
    });
    assert.equal(transformedMime, 'image/jpeg');
    assert.equal(transformFake.cleanup.mock.calls.length, 1);
  });

  it('acquires one distinct signature per file across multi-file batches and degrades single-file signature failure only when allowPartial=true', async () => {
    const threeFake = createFakeDownload([
      { name: '0.jpg', bytes: TINY_PNG },
      { name: '1.jpg', bytes: TINY_PNG },
      { name: '2.jpg', bytes: TINY_PNG },
    ]);
    let seq = 0;
    const seenSigns = new Set();
    const getSignature = vi.fn(async () => {
      seq += 1;
      if (seq === 2) return { signature: '' }; // simulate transient missing signature on file #2
      return { signature: `ONCE_SIGN_${seq}` };
    });
    const fetchImpl = vi.fn(async (_url, init) => {
      const sign = init.body.get('upload_sign');
      assert.equal(seenSigns.has(sign), false, 'reused signature must not be sent');
      seenSigns.add(sign);
      return {
        ok: true,
        status: 200,
        json: async () => ({ url: `https://img.pddpic.com/p-${seenSigns.size}.jpg`, width: 600, height: 600 }),
      };
    });

    const partial = await uploadCarouselViaApi(
      ['https://img.pddpic.com/a.jpg', 'https://img.pddpic.com/b.jpg', 'https://img.pddpic.com/c.jpg'],
      {
        getSignature,
        fetchImpl,
        downloadImagesImpl: async () => ({ filePaths: threeFake.filePaths, warnings: [], cleanup: threeFake.cleanup }),
      },
    );
    assert.equal(getSignature.mock.calls.length, 3);
    assert.equal(partial.uploaded.length, 2);
    assert.deepEqual(partial.warnings, ['carousel_image_upload_partial']);
    assert.equal(threeFake.cleanup.mock.calls.length, 1);
  });

  it('uploadCarouselViaApi caps at 10, emits carousel_image_truncated and partial warnings, and fails closed when all uploads fail', async () => {
    const twelveUrls = Array.from({ length: 12 }, (_, idx) => `https://img.pddpic.com/c-${idx}.jpg`);
    let receivedUrlCount = 0;
    const fake = createFakeDownload(
      Array.from({ length: 9 }, (_, idx) => ({ name: `${idx}.jpg`, bytes: TINY_PNG })),
    );
    let uploadCall = 0;
    const res = await uploadCarouselViaApi(twelveUrls, {
      getSignature: async () => 'SIGN_C',
      downloadImagesImpl: async (urls) => {
        receivedUrlCount = urls.length;
        return { filePaths: fake.filePaths, warnings: ['image_download_failed:9'], cleanup: fake.cleanup };
      },
      fetchImpl: async () => {
        uploadCall += 1;
        if (uploadCall === 2) return { ok: false, status: 502, json: async () => ({}) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: `https://img.pddpic.com/c-up-${uploadCall}.jpg`, width: 800, height: 800 }),
        };
      },
    });

    assert.equal(receivedUrlCount, 10);
    assert.equal(res.uploaded.length, 8);
    assert.deepEqual(res.warnings, [
      'image_download_failed:9',
      'carousel_image_truncated',
      'carousel_image_download_partial',
      'carousel_image_upload_partial',
    ]);
    assert.equal(fake.cleanup.mock.calls.length, 1);

    const failFake = createFakeDownload([{ name: '0.jpg', bytes: TINY_PNG }]);
    await assert.rejects(
      uploadCarouselViaApi(['https://img.pddpic.com/secret-c.jpg?tok=SECRET_C'], {
        getSignature: async () => 'SECRET_SIGN_C',
        downloadImagesImpl: async () => ({ filePaths: failFake.filePaths, warnings: [], cleanup: failFake.cleanup }),
        fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.exitCode === ExitCodes.BUSINESS
        && err.detail?.issue === 'image_upload_all_failed'
        && !JSON.stringify(err.detail).includes('SECRET_C')
        && !JSON.stringify(err.detail).includes('SECRET_SIGN_C'),
    );
    assert.equal(failFake.cleanup.mock.calls.length, 1);
  });

  it('uploadDetailViaApi keeps all 26 detail images without truncation warning', async () => {
    const twentySixUrls = Array.from({ length: 26 }, (_, idx) => `https://img.pddpic.com/d-${idx}.jpg`);
    let receivedCount = 0;
    const fake = createFakeDownload(
      Array.from({ length: 26 }, (_, idx) => ({ name: `${idx}.jpg`, bytes: TINY_PNG })),
    );
    const res = await uploadDetailViaApi(twentySixUrls, {
      getSignature: async () => 'SIGN_D',
      downloadImagesImpl: async (urls) => {
        receivedCount = urls.length;
        return { filePaths: fake.filePaths, warnings: [], cleanup: fake.cleanup };
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://img.pddpic.com/d-up.jpg', width: 750, height: 1000 }),
      }),
    });
    assert.equal(receivedCount, 26);
    assert.equal(res.uploaded.length, 26);
    assert.deepEqual(res.warnings, []);
    assert.equal(fake.cleanup.mock.calls.length, 1);
  });

  it('uploadDetailViaApi caps at 100, merges download warnings, and emits detail_image_truncated', async () => {
    const overLimitUrls = Array.from({ length: 102 }, (_, idx) => `https://img.pddpic.com/d-${idx}.jpg`);
    let receivedCount = 0;
    const fake = createFakeDownload(
      Array.from({ length: 99 }, (_, idx) => ({ name: `${idx}.jpg`, bytes: TINY_PNG })),
    );
    const res = await uploadDetailViaApi(overLimitUrls, {
      getSignature: async () => 'SIGN_D',
      downloadImagesImpl: async (urls) => {
        receivedCount = urls.length;
        return { filePaths: fake.filePaths, warnings: ['image_download_failed:99'], cleanup: fake.cleanup };
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://img.pddpic.com/d-up.jpg', width: 750, height: 1000 }),
      }),
    });
    assert.equal(receivedCount, 100);
    assert.equal(res.uploaded.length, 99);
    assert.deepEqual(res.warnings, [
      'image_download_failed:99',
      'detail_image_truncated',
      'detail_image_download_partial',
    ]);
    assert.equal(fake.cleanup.mock.calls.length, 1);
  });

  it('propagates abort signal into downloads and preserves E_TIMEOUT when cancelled mid-download', async () => {
    const controller = new AbortController();
    const downloadImagesImpl = vi.fn(async (_urls, opts) => {
      assert.equal(opts.signal, controller.signal);
      controller.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    await assert.rejects(
      uploadImageBatch({
        urls: ['https://img.pddpic.com/a.jpg', 'https://img.pddpic.com/b.jpg'],
        signal: controller.signal,
        downloadImagesImpl,
      }),
      (err) => err instanceof PddCliError && err.code === 'E_TIMEOUT' && err.exitCode === ExitCodes.NETWORK,
    );
    assert.equal(downloadImagesImpl.mock.calls.length, 1);
  });

  it('image-handler stops downloading subsequent images when aborted and cleans temp files', async () => {
    const controller = new AbortController();
    const fetchCalls = [];
    const originalFetch = globalThis.fetch;
    const beforeDirs = new Set(
      (await import('node:fs')).readdirSync(tmpdir()).filter((name) => name.startsWith('pdd-img-')),
    );
    globalThis.fetch = vi.fn(async (url) => {
      fetchCalls.push(url);
      if (fetchCalls.length === 1) {
        controller.abort();
        return {
          ok: true,
          body: new ReadableStream({
            start(streamController) {
              streamController.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            },
          }),
        };
      }
      return new Response('ok', { status: 200 });
    });
    try {
      await assert.rejects(
        downloadImagesToTemp(
          ['https://img.pddpic.com/a.jpg', 'https://img.pddpic.com/b.jpg'],
          { signal: controller.signal },
        ),
        (err) => err instanceof PddCliError && err.code === 'E_TIMEOUT',
      );
      assert.equal(fetchCalls.length, 1);
      const afterDirs = (await import('node:fs')).readdirSync(tmpdir())
        .filter((name) => name.startsWith('pdd-img-') && !beforeDirs.has(name));
      assert.deepEqual(afterDirs, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uploadSkuPreviewsViaApi enforces strict all-or-nothing upload and redacts URLs/signatures on error', async () => {
    const previewPlan = [
      { merchantColor: '白色', sourceImageUrl: 'https://img.pddpic.com/w.jpg?token=SECRET_W' },
      { merchantColor: '黑色', sourceImageUrl: 'https://img.pddpic.com/b.jpg?token=SECRET_B' },
    ];
    const okFake = createFakeDownload([
      { name: '0.jpg', bytes: TINY_PNG },
      { name: '1.jpg', bytes: TINY_PNG },
    ]);
    let idx = 0;
    let skuSigSeq = 0;
    const skuSignsUsed = new Set();
    const getSkuSignature = vi.fn(async () => {
      skuSigSeq += 1;
      return `SECRET_SKU_SIGN_${skuSigSeq}`;
    });
    const uploadedPlan = await uploadSkuPreviewsViaApi(previewPlan, {
      getSignature: getSkuSignature,
      downloadImagesImpl: async () => ({ filePaths: okFake.filePaths, warnings: [], cleanup: okFake.cleanup }),
      fetchImpl: async (_url, init) => {
        const sign = init.body.get('upload_sign');
        assert.equal(skuSignsUsed.has(sign), false);
        skuSignsUsed.add(sign);
        idx += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: `https://img.pddpic.com/sku-${idx}.jpg`, width: 500, height: 500 }),
        };
      },
    });
    assert.equal(getSkuSignature.mock.calls.length, 2);
    assert.deepEqual(uploadedPlan, [
      { merchantColor: '白色', uploadedImageUrl: 'https://img.pddpic.com/sku-1.jpg', width: 500, height: 500 },
      { merchantColor: '黑色', uploadedImageUrl: 'https://img.pddpic.com/sku-2.jpg', width: 500, height: 500 },
    ]);
    assert.equal(okFake.cleanup.mock.calls.length, 1);

    const partialDownload = createFakeDownload([{ name: '0.jpg', bytes: TINY_PNG }]);
    await assert.rejects(
      uploadSkuPreviewsViaApi(previewPlan, {
        getSignature: async () => 'SECRET_SKU_SIGN',
        downloadImagesImpl: async () => ({
          filePaths: partialDownload.filePaths,
          warnings: ['image_download_failed:1'],
          cleanup: partialDownload.cleanup,
        }),
        fetchImpl: vi.fn(),
      }),
      (err) => err instanceof PddCliError
        && err.detail?.issue === 'sku_preview_download_incomplete'
        && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('SECRET_W')
        && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('SECRET_B'),
    );
    assert.equal(partialDownload.cleanup.mock.calls.length, 1);

    const partialUpload = createFakeDownload([
      { name: '0.jpg', bytes: TINY_PNG },
      { name: '1.jpg', bytes: TINY_PNG },
    ]);
    let attempt = 0;
    await assert.rejects(
      uploadSkuPreviewsViaApi(previewPlan, {
        getSignature: async () => 'SECRET_SKU_SIGN',
        downloadImagesImpl: async () => ({
          filePaths: partialUpload.filePaths,
          warnings: [],
          cleanup: partialUpload.cleanup,
        }),
        fetchImpl: async () => {
          attempt += 1;
          if (attempt === 2) return { ok: false, status: 500, json: async () => ({}) };
          return {
            ok: true,
            status: 200,
            json: async () => ({ url: 'https://img.pddpic.com/sku-ok.jpg', width: 500, height: 500 }),
          };
        },
      }),
      (err) => err instanceof PddCliError
        && err.detail?.issue === 'sku_preview_upload_incomplete'
        && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('SECRET_SKU_SIGN')
        && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('pddpic.com'),
    );
    assert.equal(partialUpload.cleanup.mock.calls.length, 1);

    await assert.rejects(
      uploadSkuPreviewsViaApi([]),
      (err) => err instanceof PddCliError && err.detail?.issue === 'sku_preview_plan_missing',
    );
  });

  it.each([
    ['carousel', (urls, opts) => uploadCarouselViaApi(urls, opts)],
    ['detail', (urls, opts) => uploadDetailViaApi(urls, opts)],
  ])('stops uploading and preserves E_RATE_LIMIT on HTTP 429 (%s)', async (_label, upload) => {
    const fake = createFakeDownload([
      { name: '0.jpg', bytes: TINY_PNG },
      { name: '1.jpg', bytes: TINY_PNG },
      { name: '2.jpg', bytes: TINY_PNG },
    ]);
    let fetchCalls = 0;
    await assert.rejects(
      upload(
        ['https://img.pddpic.com/a.jpg', 'https://img.pddpic.com/b.jpg', 'https://img.pddpic.com/c.jpg'],
        {
          getSignature: async () => 'SIGN_429',
          downloadImagesImpl: async () => ({ filePaths: fake.filePaths, warnings: [], cleanup: fake.cleanup }),
          fetchImpl: async () => {
            fetchCalls += 1;
            if (fetchCalls === 1) {
              return { ok: true, status: 200, json: async () => ({ url: 'https://img.pddpic.com/ok.jpg', width: 1, height: 1 }) };
            }
            return { ok: false, status: 429, json: async () => ({}) };
          },
        },
      ),
      (err) => err instanceof PddCliError
        && err.code === 'E_RATE_LIMIT'
        && err.exitCode === ExitCodes.RATE_LIMIT
        && err.detail?.issue === 'image_upload_rate_limited',
    );
    assert.equal(fetchCalls, 2);
    assert.equal(fake.cleanup.mock.calls.length, 1);
  });

  it('maps timeout while reading the upload response body to E_TIMEOUT', async () => {
    const fake = createFakeDownload([{ name: '0.jpg', bytes: TINY_PNG }]);
    const controller = new AbortController();
    await assert.rejects(
      uploadImageBatch({
        urls: ['https://img.pddpic.com/a.jpg'],
        signal: controller.signal,
        getSignature: async () => 'SIGN_BODY',
        downloadImagesImpl: async () => ({ filePaths: fake.filePaths, warnings: [], cleanup: fake.cleanup }),
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => {
            controller.abort();
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          },
        }),
      }),
      (err) => err instanceof PddCliError && err.code === 'E_TIMEOUT' && err.exitCode === ExitCodes.NETWORK,
    );
    assert.equal(fake.cleanup.mock.calls.length, 1);
  });

  it('truncateImageUrls slices at shared carousel/detail limits and emits matching warnings', () => {
    assert.equal(CAROUSEL_MAX_COUNT, 10);
    assert.equal(DETAIL_MAX_COUNT, 100);

    const carouselExact = Array.from({ length: CAROUSEL_MAX_COUNT }, (_, idx) => `https://img.pddpic.com/c-${idx}.jpg`);
    assert.deepEqual(
      truncateImageUrls(carouselExact, { maxCount: CAROUSEL_MAX_COUNT, warning: 'carousel_image_truncated' }),
      { urls: carouselExact, truncatedCount: 0, warnings: [] },
    );

    const carouselOver = Array.from({ length: CAROUSEL_MAX_COUNT + 2 }, (_, idx) => `https://img.pddpic.com/c-${idx}.jpg`);
    assert.deepEqual(
      truncateImageUrls(carouselOver, { maxCount: CAROUSEL_MAX_COUNT, warning: 'carousel_image_truncated' }),
      { urls: carouselOver.slice(0, CAROUSEL_MAX_COUNT), truncatedCount: 2, warnings: ['carousel_image_truncated'] },
    );

    const detailOver = Array.from({ length: DETAIL_MAX_COUNT + 2 }, (_, idx) => `https://img.pddpic.com/d-${idx}.jpg`);
    assert.deepEqual(
      truncateImageUrls(detailOver, { maxCount: DETAIL_MAX_COUNT, warning: 'detail_image_truncated' }),
      { urls: detailOver.slice(0, DETAIL_MAX_COUNT), truncatedCount: 2, warnings: ['detail_image_truncated'] },
    );

    assert.deepEqual(truncateImageUrls(null, { maxCount: CAROUSEL_MAX_COUNT, warning: 'carousel_image_truncated' }), {
      urls: [],
      truncatedCount: 0,
      warnings: [],
    });
  });

  it('rejects abort errors during upload with E_TIMEOUT when the signal is aborted', async () => {
    const fake = createFakeDownload([{ name: '0.jpg', bytes: TINY_PNG }]);
    const controller = new AbortController();
    await assert.rejects(
      uploadImageBatch({
        urls: ['https://img.pddpic.com/a.jpg'],
        signal: controller.signal,
        getSignature: async () => 'SIGN_ABORT',
        downloadImagesImpl: async () => ({ filePaths: fake.filePaths, warnings: [], cleanup: fake.cleanup }),
        fetchImpl: async () => {
          controller.abort();
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        },
      }),
      (err) => err instanceof PddCliError && err.code === 'E_TIMEOUT' && err.exitCode === ExitCodes.NETWORK,
    );
    assert.equal(fake.cleanup.mock.calls.length, 1);
  });
});
