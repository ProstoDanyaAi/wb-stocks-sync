import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import dotenv from "dotenv"

import { validateSettingsPatch, type FieldErrors } from "./validate.js"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

dotenv.config({ path: path.join(root, ".env.local") })
dotenv.config({ path: path.join(root, ".env") })

const SETTINGS_PATH = path.join(root, "data/local.settings.json")

export type PublicSettings = {
  marketplaceApi: string
  contentApi: string
  warehouseId: number
  stocksCsvPath: string
  syncIntervalMs: number
  minRequestGapMs: number
  httpPort: number
  hasToken: boolean
  tokenPreview: string
}

export type SettingsPatch = {
  wbToken?: string
  marketplaceApi?: string
  contentApi?: string
  warehouseId?: number
  stocksCsvPath?: string
  syncIntervalMs?: number
  minRequestGapMs?: number
}

type StoredSettings = {
  wbToken?: string
  marketplaceApi?: string
  contentApi?: string
  warehouseId?: number
  stocksCsvPath?: string
  syncIntervalMs?: number
  minRequestGapMs?: number
}

function readStored(): StoredSettings {
  if (!fs.existsSync(SETTINGS_PATH)) return {}
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8")) as StoredSettings
  } catch {
    return {}
  }
}

function envOpt(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim()
}

function envNum(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === "") return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : fallback
}

function tokenPreview(token: string): string {
  if (!token) return ""
  if (token.length <= 8) return "••••"
  return `${token.slice(0, 4)}…${token.slice(-4)}`
}

export type AppConfig = {
  root: string
  wbToken: string
  marketplaceApi: string
  contentApi: string
  warehouseId: number
  stocksCsvPath: string
  syncIntervalMs: number
  minRequestGapMs: number
  httpPort: number
  dbPath: string
}

export function buildAppConfig(): AppConfig {
  const stored = readStored()
  const wbToken = stored.wbToken ?? envOpt("WB_TOKEN")
  return {
    root,
    wbToken,
    marketplaceApi:
      stored.marketplaceApi ??
      envOpt("WB_MARKETPLACE_API", "https://marketplace-api.essentq.ru"),
    contentApi:
      stored.contentApi ??
      envOpt("WB_CONTENT_API", "https://content-api.essentq.ru"),
    warehouseId: stored.warehouseId ?? envNum("WB_WAREHOUSE_ID", 251082),
    stocksCsvPath:
      stored.stocksCsvPath ??
      envOpt("STOCKS_CSV_PATH", path.join(root, "data/exchange/stocks.csv")),
    syncIntervalMs: stored.syncIntervalMs ?? envNum("SYNC_INTERVAL_MS", 60_000),
    minRequestGapMs: stored.minRequestGapMs ?? envNum("MIN_REQUEST_GAP_MS", 250),
    httpPort: envNum("HTTP_PORT", 3000),
    dbPath: envOpt("SYNC_DB_PATH", path.join(root, "data/sync.db")),
  }
}

export function getPublicSettings(cfg: AppConfig): PublicSettings {
  return {
    marketplaceApi: cfg.marketplaceApi,
    contentApi: cfg.contentApi,
    warehouseId: cfg.warehouseId,
    stocksCsvPath: cfg.stocksCsvPath,
    syncIntervalMs: cfg.syncIntervalMs,
    minRequestGapMs: cfg.minRequestGapMs,
    httpPort: cfg.httpPort,
    hasToken: cfg.wbToken.length > 0,
    tokenPreview: tokenPreview(cfg.wbToken),
  }
}

export class SettingsValidationError extends Error {
  readonly fields: FieldErrors
  constructor(fields: FieldErrors) {
    super("validation")
    this.fields = fields
  }
}

function hasStoredToken(): boolean {
  const stored = readStored()
  return !!(stored.wbToken?.trim() || envOpt("WB_TOKEN"))
}

export function saveSettings(patch: SettingsPatch): StoredSettings {
  const validation = validateSettingsPatch(patch, hasStoredToken())
  if (!validation.ok) {
    throw new SettingsValidationError(validation.errors)
  }

  const current = readStored()
  const next: StoredSettings = { ...current }

  if (patch.wbToken !== undefined && patch.wbToken.trim() !== "") {
    next.wbToken = patch.wbToken.trim()
  }
  if (patch.marketplaceApi !== undefined) {
    next.marketplaceApi = patch.marketplaceApi.trim()
  }
  if (patch.contentApi !== undefined) {
    next.contentApi = patch.contentApi.trim()
  }
  if (patch.warehouseId !== undefined) {
    next.warehouseId = patch.warehouseId
  }
  if (patch.stocksCsvPath !== undefined) {
    next.stocksCsvPath = patch.stocksCsvPath.trim()
  }
  if (patch.syncIntervalMs !== undefined) {
    next.syncIntervalMs = patch.syncIntervalMs
  }
  if (patch.minRequestGapMs !== undefined) {
    next.minRequestGapMs = patch.minRequestGapMs
  }

  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true })
  fs.writeFileSync(SETTINGS_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}