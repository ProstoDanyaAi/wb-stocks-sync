import crypto from "node:crypto"
import fs from "node:fs"

export function csvContentHash(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null
  const content = fs.readFileSync(filePath)
  return crypto.createHash("sha256").update(content).digest("hex")
}