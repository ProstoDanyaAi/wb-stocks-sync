import { buildAppConfig, type AppConfig } from "./settings.js"

export const config: AppConfig = buildAppConfig()

export function reloadAppConfig(): AppConfig {
  const next = buildAppConfig()
  Object.assign(config, next)
  return config
}