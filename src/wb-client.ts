import { config } from "./config.js"
import { insertApiLog } from "./db.js"

export type PutResult =
  | { ok: true }
  | { ok: false; error: string; retryAfterMs: number }

export async function putStockAmount(
  chrtId: number,
  amount: number,
  barcode: string,
): Promise<PutResult> {
  const url = `${config.marketplaceApi}/api/v3/stocks/${config.warehouseId}`
  const requestBody = JSON.stringify({ stocks: [{ chrtId, amount }] })

  let res: Response
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: config.wbToken,
        "Content-Type": "application/json",
      },
      body: requestBody,
      signal: AbortSignal.timeout(60_000),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network error"
    insertApiLog({
      barcode,
      method: "PUT",
      url,
      status: null,
      request_body: requestBody,
      response_body: "",
      error: message,
    })
    return { ok: false, error: message, retryAfterMs: 1000 }
  }

  const responseBody = (await res.text()) || "(empty)"
  insertApiLog({
    barcode,
    method: "PUT",
    url,
    status: res.status,
    request_body: requestBody,
    response_body: responseBody,
    error: res.ok ? null : `HTTP ${res.status}`,
  })

  if (res.ok) return { ok: true }

  const retryHeader = res.headers.get("X-Ratelimit-Retry")
  const retrySec = retryHeader ? Number.parseInt(retryHeader, 10) : NaN
  const retryAfterMs = Number.isFinite(retrySec) ? retrySec * 1000 : 1000

  return { ok: false, error: responseBody, retryAfterMs }
}

export async function putStockBatch(
  items: Array<{ chrtId: number; amount: number; barcode: string }>,
): Promise<PutResult> {
  if (items.length === 0) {
    return { ok: true }
  }
  const url = `${config.marketplaceApi}/api/v3/stocks/${config.warehouseId}`
  const stocks = items.map((i) => ({ chrtId: i.chrtId, amount: i.amount }))
  const requestBody = JSON.stringify({ stocks })
  const barcodeLabel =
    items.length === 1
      ? items[0]!.barcode
      : `batch:${items.length}:${items[0]!.barcode}…`

  let res: Response
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: config.wbToken,
        "Content-Type": "application/json",
      },
      body: requestBody,
      signal: AbortSignal.timeout(120_000),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network error"
    insertApiLog({
      barcode: barcodeLabel,
      method: "PUT",
      url,
      status: null,
      request_body: requestBody,
      response_body: "",
      error: message,
    })
    return { ok: false, error: message, retryAfterMs: 1000 }
  }

  const responseBody = (await res.text()) || "(empty)"
  insertApiLog({
    barcode: barcodeLabel,
    method: "PUT",
    url,
    status: res.status,
    request_body: requestBody,
    response_body: responseBody,
    error: res.ok ? null : `HTTP ${res.status}`,
  })

  if (res.ok) return { ok: true }

  const retryHeader = res.headers.get("X-Ratelimit-Retry")
  const retrySec = retryHeader ? Number.parseInt(retryHeader, 10) : NaN
  const retryAfterMs = Number.isFinite(retrySec) ? retrySec * 1000 : 1000

  return { ok: false, error: responseBody, retryAfterMs }
}

type CardListResponse = {
  cards?: Array<{
    sizes?: Array<{ chrtID: number; skus?: string[] }>
  }>
  cursor?: { updatedAt?: string; nmID?: number; total?: number }
}

export async function fetchAllBarcodeMappings(): Promise<
  Array<{ barcode: string; chrtId: number }>
> {
  const result: Array<{ barcode: string; chrtId: number }> = []
  let updatedAt: string | undefined
  let nmID: number | undefined

  for (;;) {
    const body = {
      settings: {
        cursor: {
          limit: 100,
          ...(updatedAt && nmID ? { updatedAt, nmID } : {}),
        },
        filter: { withPhoto: -1 },
      },
    }

    const res = await fetch(`${config.contentApi}/content/v2/get/cards/list`, {
      method: "POST",
      headers: {
        Authorization: config.wbToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    })

    const raw = await res.text()
    if (!res.ok) throw new Error(`Cards list HTTP ${res.status}: ${raw}`)

    const data = JSON.parse(raw) as CardListResponse
    for (const card of data.cards ?? []) {
      for (const size of card.sizes ?? []) {
        for (const sku of size.skus ?? []) {
          result.push({ barcode: sku, chrtId: size.chrtID })
        }
      }
    }

    const total = data.cursor?.total ?? 0
    if (total < 100) break
    updatedAt = data.cursor?.updatedAt
    nmID = data.cursor?.nmID
    if (!updatedAt) break
  }

  return result
}