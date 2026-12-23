import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { throwIfAborted } from '../../infra/abort.js';
import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { getLogger } from '../../infra/logger.js';
import { appendUniqueWarnings } from '../../infra/output.js';
import { GOODS_PUBLISH_UPLOAD_SIGNATURE } from '../endpoints/goods-publish.js';
import { runEndpoint } from '../run-endpoint.js';
import { downloadImagesToTemp } from './image-handler.js';

const STORE_IMAGE_URL = 'https://file.pinduoduo.com/v3/store_image';
const DEFAULT_BUCKET_TAG = 'mms-material-img';
export const CAROUSEL_MAX_COUNT = 10;
export const DETAIL_MAX_COUNT = 100;

export function truncateImageUrls(urls, { maxCount = null, warning = null } = {}) {
  const list = Array.isArray(urls) ? urls : [];
  const targetUrls = Number.isSafeInteger(maxCount) && maxCount > 0 ? list.slice(0, maxCount) : [...list];
  const truncatedCount = Math.max(0, list.length - targetUrls.length);
  const warnings = truncatedCount > 0 && warning ? [warning] : [];
  return { urls: targetUrls, truncatedCount, warnings };
}

function shouldStopUpload(err, signal) {
  return signal?.aborted || err?.name === 'AbortError'
    || err?.code === 'E_TIMEOUT' || err?.code === 'E_AUTH_EXPIRED' || err?.code === 'E_RATE_LIMIT';
}

function mediaUploadError(issue, message, hint, detail = {}) {
  return new PddCliError({
    code: 'E_BUSINESS',
    message,
    hint,
    detail: { issue, ...detail },
    exitCode: ExitCodes.BUSINESS,
  });
}

function detectImageFormat(buffer) {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (buffer.length >= 12
    && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return { mimeType: 'image/jpeg', ext: 'jpg' };
}

function parseSourceIndex(filePath, fallbackIndex, totalUrls) {
  const match = /^(\d+)\.[^.]+$/.exec(basename(String(filePath ?? '')));
  if (!match) return fallbackIndex;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed < totalUrls ? parsed : fallbackIndex;
}

function parsePositiveDimension(value) {
  if (value == null || value === '') return 0;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function resolveUploadSignature({
  bucketTag,
  getSignature,
  page,
  client,
  signal,
  deadlineAt,
  clock,
  log,
}) {
  throwIfAborted(signal);
  let rawSignature;
  if (typeof getSignature === 'function') {
    const res = await getSignature({ bucketTag, signal });
    rawSignature = typeof res === 'string' ? res : res?.signature;
  } else {
    const res = await runEndpoint(
      page,
      GOODS_PUBLISH_UPLOAD_SIGNATURE,
      { bucket_tag: bucketTag },
      { client, signal, deadlineAt, clock, log },
    );
    rawSignature = res?.signature;
  }
  const signature = typeof rawSignature === 'string' ? rawSignature.trim() : '';
  if (!signature) {
    throw mediaUploadError(
      'upload_signature_missing',
      '获取图片上传签名失败',
      '未能从商家后台获取有效图片上传签名，已停止上传',
      { bucket_tag: bucketTag },
    );
  }
  return signature;
}

async function prepareImagePayload(filePath, imageTransform) {
  const rawBuffer = await readFile(filePath);
  if (imageTransform === true) {
    const { default: sharp } = await import('sharp');
    const converted = await sharp(rawBuffer).rotate().jpeg({ quality: 92 }).toBuffer();
    return { buffer: converted, mimeType: 'image/jpeg', ext: 'jpg' };
  }
  return { buffer: rawBuffer, ...detectImageFormat(rawBuffer) };
}

async function uploadSingleFile({
  filePath,
  sourceIndex,
  signature,
  imageTransform,
  fetchImpl,
  signal,
}) {
  throwIfAborted(signal);
  const { buffer, mimeType, ext } = await prepareImagePayload(filePath, imageTransform);
  const formData = new FormData();
  formData.append('upload_sign', signature);
  formData.append('image', new Blob([buffer], { type: mimeType }), `img-${sourceIndex}.${ext}`);

  const response = await fetchImpl(STORE_IMAGE_URL, {
    method: 'POST',
    body: formData,
    signal,
  });
  if (response?.status === 429) {
    throw new PddCliError({
      code: 'E_RATE_LIMIT',
      message: '图片上传接口触发限流',
      hint: '图片存储接口返回 429，已停止上传，请稍后重试',
      detail: { issue: 'image_upload_rate_limited', status: 429 },
      exitCode: ExitCodes.RATE_LIMIT,
    });
  }
  if (!response?.ok) {
    throw mediaUploadError(
      'image_upload_http_failed',
      '图片上传接口返回非成功状态',
      '图片存储接口响应失败，已停止当前图片上传',
      { status: response?.status ?? null },
    );
  }
  let json;
  try {
    json = await response.json();
  } catch (err) {
    throwIfAborted(signal);
    if (shouldStopUpload(err, signal)) throw err;
    throw mediaUploadError(
      'image_upload_response_invalid',
      '图片上传接口响应无法解析',
      '图片存储接口未返回有效 JSON',
      { status: response.status },
    );
  }
  const url = String(json?.url ?? json?.img_url ?? json?.result?.img_url ?? '').trim();
  if (!url || !isValidHttpUrl(url)) {
    throw mediaUploadError(
      'image_upload_url_missing',
      '图片上传结果缺少有效地址',
      '图片存储接口未返回可用图片地址',
      { status: response.status },
    );
  }
  return {
    sourceIndex,
    url,
    width: parsePositiveDimension(json?.width ?? json?.result?.width),
    height: parsePositiveDimension(json?.height ?? json?.result?.height),
  };
}

function prepareDownloadEntries(downloaded, requestedCount, allowPartial) {
  const filePaths = Array.isArray(downloaded?.filePaths) ? downloaded.filePaths : [];
  const downloadWarnings = Array.isArray(downloaded?.warnings) ? [...downloaded.warnings] : [];
  const failedDownloadCount = Math.max(0, requestedCount - filePaths.length);

  if (filePaths.length === 0) {
    throw mediaUploadError(
      'image_download_all_failed',
      '源图片全部下载失败',
      '未成功下载任何待上传图片，已停止上传',
      { requested: requestedCount, downloaded: 0 },
    );
  }
  if (!allowPartial && failedDownloadCount > 0) {
    throw mediaUploadError(
      'image_download_incomplete',
      '源图片下载不完整',
      '严格模式下所有图片均需下载成功，已停止上传',
      { requested: requestedCount, downloaded: filePaths.length },
    );
  }

  const entries = filePaths
    .map((filePath, idx) => ({
      filePath,
      sourceIndex: parseSourceIndex(filePath, idx, requestedCount),
    }))
    .sort((left, right) => left.sourceIndex - right.sourceIndex);
  return { entries, downloadWarnings, failedDownloadCount };
}

async function uploadPreparedEntries(entries, {
  requestedCount,
  allowPartial,
  bucketTag,
  imageTransform,
  page,
  client,
  signal,
  deadlineAt,
  clock,
  getSignature,
  fetchImpl,
  log,
}) {
  const uploaded = [];
  let failedUploadCount = 0;
  for (const entry of entries) {
    throwIfAborted(signal);
    try {
      // /galerie/business/get_signature returns a single-use upload_sign per image.
      const signature = await resolveUploadSignature({
        bucketTag, getSignature, page, client, signal, deadlineAt, clock, log,
      });
      const result = await uploadSingleFile({
        filePath: entry.filePath, sourceIndex: entry.sourceIndex, signature, imageTransform, fetchImpl, signal,
      });
      uploaded.push(result);
    } catch (err) {
      if (shouldStopUpload(err, signal)) {
        throwIfAborted(signal);
        throw err;
      }
      failedUploadCount += 1;
      if (!allowPartial) {
        throw mediaUploadError(
          'image_upload_incomplete',
          '图片上传失败',
          '严格模式下所有图片均需上传成功，已停止保存草稿',
          { requested: requestedCount, downloaded: entries.length, uploaded: uploaded.length, failed_count: failedUploadCount },
        );
      }
    }
  }
  if (uploaded.length === 0) {
    throw mediaUploadError(
      'image_upload_all_failed',
      '图片全部上传失败',
      '未确认任何图片上传成功，已停止后续操作',
      { requested: requestedCount, downloaded: entries.length, uploaded: 0 },
    );
  }
  return { uploaded, failedUploadCount };
}

export async function uploadImageBatch({
  urls,
  maxCount = null,
  allowPartial = false,
  bucketTag = DEFAULT_BUCKET_TAG,
  imageTransform = false,
  page = null,
  client = null,
  signal = undefined,
  deadlineAt = undefined,
  clock = undefined,
  getSignature = null,
  fetchImpl = fetch,
  downloadImagesImpl = downloadImagesToTemp,
  log = getLogger(),
} = {}) {
  throwIfAborted(signal);
  const { urls: targetUrls, truncatedCount } = truncateImageUrls(urls, { maxCount });
  if (targetUrls.length === 0) {
    throw mediaUploadError(
      'image_batch_empty',
      '待上传图片列表为空',
      '至少需要一张有效图片',
      { requested: 0 },
    );
  }

  let downloaded;
  try {
    downloaded = await downloadImagesImpl(targetUrls, { signal });
  } catch (err) {
    if (shouldStopUpload(err, signal)) {
      throwIfAborted(signal);
      throw err;
    }
    throw mediaUploadError(
      'image_download_failed',
      '源图片下载失败',
      '下载待上传图片时发生错误，已停止上传',
      { requested: targetUrls.length, downloaded: 0 },
    );
  }

  try {
    const { entries, downloadWarnings, failedDownloadCount } = prepareDownloadEntries(
      downloaded,
      targetUrls.length,
      allowPartial,
    );
    const { uploaded, failedUploadCount } = await uploadPreparedEntries(entries, {
      requestedCount: targetUrls.length,
      allowPartial,
      bucketTag,
      imageTransform,
      page,
      client,
      signal,
      deadlineAt,
      clock,
      getSignature,
      fetchImpl,
      log,
    });

    log?.info?.(
      {
        requested: targetUrls.length,
        downloaded: entries.length,
        uploaded: uploaded.length,
        truncated: truncatedCount,
        failed_download: failedDownloadCount,
        failed_upload: failedUploadCount,
        image_transform: Boolean(imageTransform),
      },
      'goods-publish: api media batch uploaded',
    );

    return {
      uploaded,
      failedDownloadCount,
      failedUploadCount,
      truncatedCount,
      warnings: downloadWarnings,
    };
  } finally {
    downloaded?.cleanup?.();
  }
}

export async function uploadCarouselViaApi(urls, options = {}) {
  const result = await uploadImageBatch({
    ...options,
    urls,
    maxCount: options.maxCount ?? CAROUSEL_MAX_COUNT,
    allowPartial: true,
  });
  const warnings = [];
  appendUniqueWarnings(warnings, result.warnings);
  if (result.truncatedCount > 0) warnings.push('carousel_image_truncated');
  if (result.failedDownloadCount > 0) warnings.push('carousel_image_download_partial');
  if (result.failedUploadCount > 0) warnings.push('carousel_image_upload_partial');
  return {
    uploaded: result.uploaded,
    warnings,
  };
}

export async function uploadDetailViaApi(urls, options = {}) {
  const result = await uploadImageBatch({
    ...options,
    urls,
    maxCount: options.maxCount ?? DETAIL_MAX_COUNT,
    allowPartial: true,
  });
  const warnings = [];
  appendUniqueWarnings(warnings, result.warnings);
  if (result.truncatedCount > 0) warnings.push('detail_image_truncated');
  if (result.failedDownloadCount > 0) warnings.push('detail_image_download_partial');
  if (result.failedUploadCount > 0) warnings.push('detail_image_upload_partial');
  return {
    uploaded: result.uploaded,
    warnings,
  };
}

export async function uploadSkuPreviewsViaApi(previewPlan, options = {}) {
  if (!Array.isArray(previewPlan) || previewPlan.length === 0) {
    throw mediaUploadError(
      'sku_preview_plan_missing',
      'SKU 颜色预览图计划为空',
      'SKU 颜色预览图未能安全对应，已停止保存草稿',
      { expected_count: 0 },
    );
  }
  let result;
  try {
    result = await uploadImageBatch({
      ...options,
      urls: previewPlan.map((item) => item.sourceImageUrl),
      maxCount: null,
      allowPartial: false,
    });
  } catch (err) {
    if (shouldStopUpload(err, options.signal)) throw err;
    const rawIssue = err instanceof PddCliError ? err.detail?.issue : null;
    const mappedIssue = rawIssue === 'image_download_incomplete'
      || rawIssue === 'image_download_all_failed'
      || rawIssue === 'image_download_failed'
      ? 'sku_preview_download_incomplete'
      : 'sku_preview_upload_incomplete';
    throw mediaUploadError(
      mappedIssue,
      mappedIssue === 'sku_preview_download_incomplete'
        ? 'SKU 颜色预览图下载不完整'
        : 'SKU 颜色预览图上传失败',
      'SKU 颜色预览图未能安全上传，已停止保存草稿',
      {
        expected_count: previewPlan.length,
        downloaded_count: err?.detail?.downloaded ?? 0,
        uploaded_count: err?.detail?.uploaded ?? 0,
      },
    );
  }
  return previewPlan.map((item, idx) => ({
    merchantColor: item.merchantColor,
    uploadedImageUrl: result.uploaded[idx].url,
    width: result.uploaded[idx].width,
    height: result.uploaded[idx].height,
  }));
}
