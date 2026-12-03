import path from "node:path"

import type { SettingsPatch } from "./settings.js"

export type FieldErrors = Record<string, string>

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: FieldErrors }

const ALLOWED_SORT = new Set([
  "id",
  "barcode",
  "amount",
  "status",
  "amount_before",
  "updated",
])

export function isHttpsOrHttpUrl(value: string): boolean {
  try {
    const u = new URL(value)
    return u.protocol === "https:" || u.protocol === "http:"
  } catch {
    return false
  }
}

export function validateSettingsPatch(
  patch: SettingsPatch,
  hasExistingToken: boolean,
): ValidationResult {
  const errors: FieldErrors = {}

  if (patch.wbToken !== undefined && patch.wbToken.trim() !== "") {
    const t = patch.wbToken.trim()
    if (t.length < 8) {
      errors.wbToken = "Токен слишком короткий (минимум 8 символов)."
    } else if (t.length > 4096) {
      errors.wbToken = "Токен слишком длинный."
    }
  }

  if (patch.marketplaceApi !== undefined) {
    const v = patch.marketplaceApi.trim()
    if (!v) errors.marketplaceApi = "Укажите URL Marketplace API."
    else if (!isHttpsOrHttpUrl(v)) {
      errors.marketplaceApi = "Некорректный URL (нужен http:// или https://)."
    }
  }

  if (patch.contentApi !== undefined) {
    const v = patch.contentApi.trim()
    if (!v) errors.contentApi = "Укажите URL Content API."
    else if (!isHttpsOrHttpUrl(v)) {
      errors.contentApi = "Некорректный URL (нужен http:// или https://)."
    }
  }

  if (patch.warehouseId !== undefined) {
    if (
      !Number.isInteger(patch.warehouseId) ||
      patch.warehouseId < 1 ||
      patch.warehouseId > 999_999_999
    ) {
      errors.warehouseId = "ID склада — целое число от 1 до 999999999."
    }
  }

  if (patch.stocksCsvPath !== undefined) {
    const p = patch.stocksCsvPath.trim()
    if (!p) errors.stocksCsvPath = "Укажите путь к stocks.csv."
    else if (p.includes("\0")) errors.stocksCsvPath = "Недопустимые символы в пути."
    else if (p.length > 512) errors.stocksCsvPath = "Путь слишком длинный."
  }

  if (patch.syncIntervalMs !== undefined) {
    if (
      !Number.isInteger(patch.syncIntervalMs) ||
      patch.syncIntervalMs < 5_000 ||
      patch.syncIntervalMs > 3_600_000
    ) {
      errors.syncIntervalMs =
        "Интервал — целое число от 5000 до 3600000 мс (5 с … 1 ч)."
    }
  }

  if (patch.minRequestGapMs !== undefined) {
    if (
      !Number.isInteger(patch.minRequestGapMs) ||
      patch.minRequestGapMs < 0 ||
      patch.minRequestGapMs > 60_000
    ) {
      errors.minRequestGapMs = "Пауза между PUT — от 0 до 60000 мс."
    }
  }

  const willHaveToken =
    hasExistingToken ||
    (patch.wbToken !== undefined && patch.wbToken.trim() !== "")
  if (!willHaveToken && Object.keys(patch).length > 0 && patch.wbToken === "") {
    // only warn if user explicitly sent empty on first setup — optional
  }

  return Object.keys(errors).length ? { ok: false, errors } : { ok: true }
}

export function validateListQuery(input: {
  limit: number
  offset: number
  sort: string
  order: string
}): ValidationResult {
  const errors: FieldErrors = {}
  if (!Number.isFinite(input.limit) || input.limit < 1 || input.limit > 200) {
    errors.limit = "limit: от 1 до 200."
  }
  if (!Number.isFinite(input.offset) || input.offset < 0) {
    errors.offset = "offset: неотрицательное число."
  }
  if (!ALLOWED_SORT.has(input.sort)) {
    errors.sort = `sort: допустимы ${[...ALLOWED_SORT].join(", ")}.`
  }
  if (input.order !== "ASC" && input.order !== "DESC") {
    errors.order = "order: asc или desc."
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true }
}

export function sanitizeBarcode(barcode: string): string | null {
  const b = barcode.trim()
  if (!b || b.length > 64) return null
  if (!/^[0-9A-Za-z\-_.]+$/.test(b)) return null
  return b
}

export function assertSafeSort(sort: string): string {
  return ALLOWED_SORT.has(sort) ? sort : "id"
}

export function parseLimitOffset(url: URL): { limit: number; offset: number } | null {
  const limitRaw = url.searchParams.get("limit") ?? "50"
  const offsetRaw = url.searchParams.get("offset") ?? "0"
  const limit = Number.parseInt(limitRaw, 10)
  const offset = Number.parseInt(offsetRaw, 10)
  if (!Number.isFinite(limit) || !Number.isFinite(offset)) return null
  return {
    limit: Math.min(200, Math.max(1, limit)),
    offset: Math.max(0, offset),
  }
}

export function resolveStocksPath(projectRoot: string, userPath: string): string {
  const p = userPath.trim()
  return path.isAbsolute(p) ? p : path.resolve(projectRoot, p)
}