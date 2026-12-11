import { makeFunctionReference } from "convex/server";
import { httpAction } from "../_generated/server";
import { signalBodyFromRequest, stringFrom } from "../scannerSignal/httpAdapter";
import { emptyResponse, jsonResponse, objectFrom } from "./shared";

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

type MobileResultInput = {
  resultId: string;
  kind: "text" | "barcode" | "photo" | "dictation";
  text?: string;
  format?: string;
  contentType?: string;
  byteCount: number;
  checksum?: string;
  clientCreatedAt: number;
};

type MobileCursorDeliveryInput = {
  deliveryId: string;
  resultId: string;
  targetDeviceId: string;
  kind: "barcode" | "text";
  text: string;
  format?: string;
  clientCreatedAt: number;
};

const putCloudBatchRef = makeFunctionReference<
  "mutation",
  {
    deviceId: string;
    deviceSecret: string;
    batchId: string;
    clientCreatedAt: number;
    results: MobileResultInput[];
    autoReady?: boolean;
    cursorDelivery?: MobileCursorDeliveryInput;
  },
  unknown
>("cloudWorkspace:putBatch");

function parseMobileResult(value: unknown): MobileResultInput | null {
  const record = objectFrom(value);
  const resultId = stringFrom(record.resultId, 240);
  const kind = record.kind;
  const byteCount = numberField(record, "byteCount");
  const clientCreatedAt = numberField(record, "clientCreatedAt");
  if (
    !resultId
    || (kind !== "text" && kind !== "barcode" && kind !== "photo" && kind !== "dictation")
    || byteCount === undefined
    || byteCount < 0
    || clientCreatedAt === undefined
  ) {
    return null;
  }
  const text = stringFrom(record.text, 20_000) ?? undefined;
  const format = stringFrom(record.format, 80) ?? undefined;
  const contentType = stringFrom(record.contentType, 120) ?? undefined;
  const checksum = stringFrom(record.checksum, 128) ?? undefined;
  return {
    resultId,
    kind,
    ...(text !== undefined ? { text } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
    byteCount,
    ...(checksum !== undefined ? { checksum } : {}),
    clientCreatedAt,
  };
}

export const mobileOutboxSyncHttpHandler = httpAction(async (ctx, request) => {
  if (request.method === "OPTIONS") return emptyResponse();
  const body = await signalBodyFromRequest(request);
  const deviceId = stringFrom(body.deviceId, 120);
  const deviceSecret = stringFrom(body.deviceSecret, 240);
  const batchId = stringFrom(body.batchId, 240);
  const clientCreatedAt = numberField(body, "clientCreatedAt");
  const rawResults = objectFrom(body).results;
  const results = Array.isArray(rawResults) ? rawResults.map(parseMobileResult) : [];
  if (!deviceId || !deviceSecret || !batchId || clientCreatedAt === undefined || results.some((item) => !item)) {
    return jsonResponse({ error: "Invalid outbox batch" }, 400);
  }
  const autoReady = body.autoReady === true ? true : undefined;
  let cursorDelivery: MobileCursorDeliveryInput | undefined;
  if (body.cursorDelivery !== undefined && body.cursorDelivery !== null) {
    const raw = objectFrom(body.cursorDelivery);
    const deliveryId = stringFrom(raw.deliveryId, 240);
    const resultId = stringFrom(raw.resultId, 240);
    const targetDeviceId = stringFrom(raw.targetDeviceId, 240);
    const kind = raw.kind === "barcode" || raw.kind === "text" ? raw.kind : null;
    const text = stringFrom(raw.text, 20_000);
    const format = stringFrom(raw.format, 80) ?? undefined;
    const deliveryClientCreatedAt = numberField(raw, "clientCreatedAt");
    if (!deliveryId || !resultId || !targetDeviceId || !kind || !text || deliveryClientCreatedAt === undefined) {
      return jsonResponse({ error: "Invalid cursorDelivery in outbox batch" }, 400);
    }
    cursorDelivery = {
      deliveryId,
      resultId,
      targetDeviceId,
      kind,
      text,
      ...(format ? { format } : {}),
      clientCreatedAt: deliveryClientCreatedAt,
    };
  }
  return jsonResponse(await ctx.runMutation(putCloudBatchRef, {
    deviceId,
    deviceSecret,
    batchId,
    clientCreatedAt,
    results: results.filter((item): item is MobileResultInput => item !== null),
    ...(autoReady ? { autoReady } : {}),
    ...(cursorDelivery ? { cursorDelivery } : {}),
  }));
});

const mobileWorkspaceSyncRef = makeFunctionReference<
  "query",
  { deviceId: string; deviceSecret: string; sinceSeq: number | null; cursor?: string | null; limit?: number },
  unknown
>("cloudWorkspace:mobileWorkspaceSync");

const deleteWorkspaceResultsForDeviceRef = makeFunctionReference<
  "mutation",
  { deviceId: string; deviceSecret: string; resultIds: string[] },
  unknown
>("cloudWorkspace:deleteWorkspaceResultsForDevice");

const restoreWorkspaceResultsForDeviceRef = makeFunctionReference<
  "mutation",
  { deviceId: string; deviceSecret: string; resultIds: string[] },
  unknown
>("cloudWorkspace:restoreWorkspaceResultsForDevice");

const createPhotoDownloadUrlsRef = makeFunctionReference<
  "action",
  { deviceId: string; deviceSecret: string; items: Array<{ batchId: string; resultId: string }> },
  unknown
>("cloudWorkspace:createPhotoDownloadUrls");

export const mobileWorkspaceSyncHttpHandler = httpAction(async (ctx, request) => {
  if (request.method === "OPTIONS") return emptyResponse();
  const body = await signalBodyFromRequest(request);
  const deviceId = stringFrom(body.deviceId, 120);
  const deviceSecret = stringFrom(body.deviceSecret, 240);
  if (!deviceId || !deviceSecret) {
    return jsonResponse({ error: "Missing device credentials" }, 400);
  }
  const rawSince = body.sinceSeq;
  const sinceSeq = rawSince === null || rawSince === undefined
    ? null
    : typeof rawSince === "number" && Number.isSafeInteger(rawSince) && rawSince >= 0
      ? rawSince
      : undefined;
  if (sinceSeq === undefined) {
    return jsonResponse({ error: "Invalid sinceSeq" }, 400);
  }
  const rawCursor = body.cursor;
  const cursor = rawCursor === null || rawCursor === undefined
    ? null
    : typeof rawCursor === "string" && rawCursor.length <= 2048
      ? rawCursor
      : undefined;
  if (cursor === undefined) {
    return jsonResponse({ error: "Invalid cursor" }, 400);
  }
  const limit = numberField(body, "limit");
  return jsonResponse(await ctx.runQuery(mobileWorkspaceSyncRef, {
    deviceId,
    deviceSecret,
    sinceSeq,
    cursor,
    ...(limit !== undefined ? { limit } : {}),
  }));
});

export const mobileResultDeletionHttpHandler = httpAction(async (ctx, request) => {
  if (request.method === "OPTIONS") return emptyResponse();
  const body = await signalBodyFromRequest(request);
  const deviceId = stringFrom(body.deviceId, 120);
  const deviceSecret = stringFrom(body.deviceSecret, 240);
  const rawResultIds = objectFrom(body).resultIds;
  if (!deviceId || !deviceSecret || !Array.isArray(rawResultIds) || rawResultIds.some((item) => typeof item !== "string")) {
    return jsonResponse({ error: "Invalid result deletion request" }, 400);
  }
  return jsonResponse(await ctx.runMutation(deleteWorkspaceResultsForDeviceRef, {
    deviceId,
    deviceSecret,
    resultIds: rawResultIds.slice(0, 500),
  }));
});

export const mobileResultRestoreHttpHandler = httpAction(async (ctx, request) => {
  if (request.method === "OPTIONS") return emptyResponse();
  const body = await signalBodyFromRequest(request);
  const deviceId = stringFrom(body.deviceId, 120);
  const deviceSecret = stringFrom(body.deviceSecret, 240);
  const rawResultIds = objectFrom(body).resultIds;
  if (!deviceId || !deviceSecret || !Array.isArray(rawResultIds) || rawResultIds.some((item) => typeof item !== "string")) {
    return jsonResponse({ error: "Invalid result restore request" }, 400);
  }
  return jsonResponse(await ctx.runMutation(restoreWorkspaceResultsForDeviceRef, {
    deviceId,
    deviceSecret,
    resultIds: rawResultIds.slice(0, 500),
  }));
});

export const mobilePhotoDownloadUrlsHttpHandler = httpAction(async (ctx, request) => {
  if (request.method === "OPTIONS") return emptyResponse();
  const body = await signalBodyFromRequest(request);
  const deviceId = stringFrom(body.deviceId, 120);
  const deviceSecret = stringFrom(body.deviceSecret, 240);
  const rawItems = objectFrom(body).items;
  if (!deviceId || !deviceSecret || !Array.isArray(rawItems) || rawItems.length === 0) {
    return jsonResponse({ error: "Invalid photo download request" }, 400);
  }
  const items: Array<{ batchId: string; resultId: string }> = [];
  for (const raw of rawItems.slice(0, 20)) {
    const entry = objectFrom(raw);
    const batchId = stringFrom(entry.batchId, 240);
    const resultId = stringFrom(entry.resultId, 240);
    if (!batchId || !resultId) return jsonResponse({ error: "Invalid photo reference" }, 400);
    items.push({ batchId, resultId });
  }
  return jsonResponse(await ctx.runAction(createPhotoDownloadUrlsRef, {
    deviceId,
    deviceSecret,
    items,
  }));
});
