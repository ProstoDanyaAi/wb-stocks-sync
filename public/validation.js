/** Клиентская валидация (зеркало src/validate.ts). */

export function isHttpsOrHttpUrl(value) {
  try {
    const u = new URL(value)
    return u.protocol === "https:" || u.protocol === "http:"
  } catch {
    return false
  }
}

export function validateSettingsForm(data, hasExistingToken) {
  const errors = {}

  if (data.wbToken) {
    const t = data.wbToken.trim()
    if (t.length < 8) errors.wbToken = "Токен слишком короткий (минимум 8 символов)."
    else if (t.length > 4096) errors.wbToken = "Токен слишком длинный."
  } else if (!hasExistingToken) {
    errors.wbToken = "Укажите WB_TOKEN для первой настройки."
  }

  const market = data.marketplaceApi?.trim() ?? ""
  if (!market) errors.marketplaceApi = "Укажите URL Marketplace API."
  else if (!isHttpsOrHttpUrl(market)) {
    errors.marketplaceApi = "Некорректный URL (http:// или https://)."
  }

  const content = data.contentApi?.trim() ?? ""
  if (!content) errors.contentApi = "Укажите URL Content API."
  else if (!isHttpsOrHttpUrl(content)) {
    errors.contentApi = "Некорректный URL (http:// или https://)."
  }

  const wh = Number(data.warehouseId)
  if (!Number.isInteger(wh) || wh < 1 || wh > 999_999_999) {
    errors.warehouseId = "ID склада — целое от 1 до 999999999."
  }

  const csvPath = data.stocksCsvPath?.trim() ?? ""
  if (!csvPath) errors.stocksCsvPath = "Укажите путь к stocks.csv."
  else if (csvPath.length > 512) errors.stocksCsvPath = "Путь слишком длинный."

  const interval = Number(data.syncIntervalMs)
  if (!Number.isInteger(interval) || interval < 5000 || interval > 3_600_000) {
    errors.syncIntervalMs = "Интервал от 5000 до 3600000 мс."
  }

  return errors
}