import { config } from "./config.js"
import { createAppServer } from "./server.js"
import { kickoffInitialPass, startSync } from "./sync.js"

const server = createAppServer()

server.listen(config.httpPort, () => {
  console.log(`[http] http://localhost:${config.httpPort}`)
  if (config.wbToken.trim()) {
    startSync()
    void kickoffInitialPass()
  } else {
    console.log(
      "[config] Токен не задан — откройте UI → «Настройки», сохраните и нажмите «Проверка»",
    )
  }
})