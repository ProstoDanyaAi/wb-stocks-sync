import fs from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import path from "node:path"

import { config, reloadAppConfig } from "./config.js"
import {
  getDashboardStatus,
  listApiLogs,
  listFailures,
  listQueueItems,
} from "./db.js"
import {
  getPublicSettings,
  saveSettings,
  SettingsValidationError,
  type SettingsPatch,
} from "./settings.js"
import {
  assertSafeSort,
  validateListQuery,
} from "./validate.js"
import {
  clearUpload,
  getBulkBatchSize,
  kickoffInitialPass,
  runBulkUploadFlush,
  runVerificationPass,
  setBulkBatchSize,
  startSync,
  triggerFilePass,
} from "./sync.js"

const PUBLIC = path.join(config.root, "public")

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

function sendValidation(res: ServerResponse, errors: Record<string, string>) {
  sendJson(res, 400, { error: "validation", fields: errors })
}

function wantsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? ""
  return accept.includes("text/html")
}

function parseQuery(url: URL) {
  const limit = Math.min(
    200,
    Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "50", 10)),
  )
  const offset = Math.max(
    0,
    Number.parseInt(url.searchParams.get("offset") ?? "0", 10),
  )
  return { limit, offset }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

function serveStatic(res: ServerResponse, filePath: string) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return false
  }
  const ext = path.extname(filePath)
  res.writeHead(200, {
    "Content-Type": MIME[ext] ?? "application/octet-stream",
    "Cache-Control": "public, max-age=300",
  })
  fs.createReadStream(filePath).pipe(res)
  return true
}

function sendNotFound(res: ServerResponse, req: IncomingMessage) {
  const page = path.join(PUBLIC, "404.html")
  if (wantsHtml(req) && serveStatic(res, page)) return
  sendJson(res, 404, { error: "Not found" })
}

export function createAppServer() {
  return createServer(async (req, res) => {
    if (!req.url || !req.method) {
      sendJson(res, 400, { error: "Bad request" })
      return
    }

    const url = new URL(req.url, `http://127.0.0.1:${config.httpPort}`)
    const pathname =
      url.pathname.length > 1 && url.pathname.endsWith("/")
        ? url.pathname.slice(0, -1)
        : url.pathname
    const sort = assertSafeSort(url.searchParams.get("sort") ?? "id")
    const order = url.searchParams.get("order") === "desc" ? "DESC" : "ASC"
    const { limit, offset } = parseQuery(url)
    const listQuery = validateListQuery({ limit, offset, sort, order })

    const triggerSync = async () => {
      await readBody(req)
      const force = url.searchParams.get("force") !== "0"
      const result = await triggerFilePass(force)
      sendJson(res, 200, result)
    }

    try {
      if (req.method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, getDashboardStatus())
        return
      }
      if (req.method === "GET" && pathname === "/api/items") {
        if (!listQuery.ok) {
          sendValidation(res, listQuery.errors)
          return
        }
        sendJson(res, 200, {
          items: listQueueItems(limit, offset, sort, order),
        })
        return
      }
      if (req.method === "GET" && pathname === "/api/failures") {
        if (!listQuery.ok) {
          sendValidation(res, listQuery.errors)
          return
        }
        sendJson(res, 200, { items: listFailures(limit, offset) })
        return
      }
      if (req.method === "GET" && pathname === "/api/logs") {
        if (!listQuery.ok) {
          sendValidation(res, listQuery.errors)
          return
        }
        sendJson(res, 200, { items: listApiLogs(limit, offset) })
        return
      }
      if (
        pathname === "/api/trigger-sync" &&
        (req.method === "POST" || req.method === "GET")
      ) {
        await triggerSync()
        return
      }
      if (
        (pathname === "/api/clear-upload" ||
          pathname === "/api/upload/pause") &&
        (req.method === "POST" || req.method === "GET")
      ) {
        await readBody(req)
        const result = await clearUpload()
        sendJson(res, 200, result)
        return
      }
      if (req.method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, getPublicSettings(config))
        return
      }
      if (req.method === "POST" && pathname === "/api/settings") {
        const raw = await readBody(req)
        let patch: SettingsPatch = {}
        try {
          patch = (raw ? JSON.parse(raw) : {}) as SettingsPatch
        } catch {
          sendJson(res, 400, { error: "Invalid JSON" })
          return
        }
        try {
          saveSettings(patch)
        } catch (e) {
          if (e instanceof SettingsValidationError) {
            sendValidation(res, e.fields)
            return
          }
          throw e
        }
        reloadAppConfig()
        startSync()
        void kickoffInitialPass()
        sendJson(res, 200, {
          ...getPublicSettings(config),
          message: "Настройки сохранены.",
        })
        return
      }
      if (req.method === "GET" && pathname === "/api/upload-bulk") {
        sendJson(res, 200, { bulkBatchSize: getBulkBatchSize() })
        return
      }
      if (
        pathname === "/api/upload-bulk" &&
        (req.method === "POST" || req.method === "GET")
      ) {
        const raw = await readBody(req)
        let batchSize: number | undefined
        const qs = url.searchParams.get("size")
        if (qs) batchSize = Number.parseInt(qs, 10)
        if (raw) {
          try {
            const body = JSON.parse(raw) as { bulkBatchSize?: number }
            if (body.bulkBatchSize !== undefined) {
              batchSize = body.bulkBatchSize
            }
          } catch {
            sendJson(res, 400, { error: "Invalid JSON" })
            return
          }
        }
        if (
          batchSize !== undefined &&
          (!Number.isFinite(batchSize) || batchSize < 1 || batchSize > 1000)
        ) {
          sendJson(res, 400, {
            error: "validation",
            fields: { bulkBatchSize: "От 1 до 1000." },
          })
          return
        }
        if (batchSize !== undefined) setBulkBatchSize(batchSize)
        const result = await runBulkUploadFlush(batchSize)
        sendJson(res, result.ok ? 200 : 400, result)
        return
      }
      if (
        pathname === "/api/verify" &&
        (req.method === "POST" || req.method === "GET")
      ) {
        await readBody(req)
        reloadAppConfig()
        const result = await runVerificationPass()
        sendJson(res, result.ok ? 200 : 400, result)
        return
      }
      if (req.method === "GET" && pathname === "/robots.txt") {
        if (serveStatic(res, path.join(PUBLIC, "robots.txt"))) return
      }
      if (req.method === "GET" && pathname === "/sitemap.xml") {
        res.writeHead(200, {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        })
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://127.0.0.1:${config.httpPort}/</loc></url></urlset>`,
        )
        return
      }
      if (req.method === "GET" && pathname === "/favicon.ico") {
        if (serveStatic(res, path.join(PUBLIC, "favicon.svg"))) return
      }
      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        })
        fs.createReadStream(path.join(PUBLIC, "index.html")).pipe(res)
        return
      }
      if (req.method === "GET" && pathname === "/privacy") {
        if (serveStatic(res, path.join(PUBLIC, "privacy.html"))) return
      }
      if (req.method === "GET" && pathname.startsWith("/assets/")) {
        const rel = path.normalize(pathname.replace("/assets/", ""))
        if (rel.startsWith("..")) {
          sendNotFound(res, req)
          return
        }
        if (serveStatic(res, path.join(PUBLIC, rel))) return
      }

      if (req.method !== "GET") await readBody(req)
      sendNotFound(res, req)
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : "Server error",
      })
    }
  })
}