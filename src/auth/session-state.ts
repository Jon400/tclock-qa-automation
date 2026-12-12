import { rename, writeFile } from 'node:fs/promises'
import type { APIRequest, Browser, BrowserContextOptions } from '@playwright/test'
import { WebRoute } from '../api/routes'
import type { Role } from '../config/enum'
import { pinUiPreferences } from '../config/locale'
import { storageStatePath } from '../config/paths'
import { requirePhone, type Settings } from '../config/settings'
import { exists } from '../utils/file-utils'
import { loginWithPasskeyLocked } from './passkey-login'
import { withPasskeyLock } from './passkey-store'

export interface SessionContext {
  browser: Browser
  request: APIRequest
  contextOptions: BrowserContextOptions
  settings: Settings
}

// TClock keeps one session per user: a new login ends the user's previous session, and a
// session ends after 15 minutes idle. The storage state the setup project saved can therefore
// be dead when a test starts. Returns the role's storage state file once it holds a live
// session, logging in again only when it does not.
export async function liveStorageState(role: Role, context: SessionContext): Promise<string> {
  const file = storageStatePath(role)
  if (await isSessionAlive(file, context)) return file
  await withPasskeyLock(role, async () => {
    // Another worker may have logged in while this one waited; a second login would end it.
    if (await isSessionAlive(file, context)) return
    await saveNewSession(role, file, context)
  })
  return file
}

// 200 is alive and 401 is expired. Any other answer (a 5xx, a Cloudflare page) means the dev
// host is unhealthy, which a new login would only hide behind a missing login form.
async function isSessionAlive(
  file: string,
  { request, settings }: SessionContext
): Promise<boolean> {
  if (!(await exists(file))) return false
  const api = await request.newContext({ baseURL: settings.baseUrl, storageState: file })
  try {
    const response = await api.get(WebRoute.authSession, { failOnStatusCode: false })
    if (response.status() === 401) return false
    if (!response.ok()) {
      throw new Error(
        `${settings.baseUrl} answered ${response.status()} on ${WebRoute.authSession}: ` +
          'the dev host is unhealthy, the session did not expire'
      )
    }
    return true
  } finally {
    await api.dispose()
  }
}

async function saveNewSession(
  role: Role,
  file: string,
  { browser, contextOptions, settings }: SessionContext
): Promise<void> {
  const browserContext = await browser.newContext(contextOptions)
  try {
    await pinUiPreferences(browserContext)
    const page = await browserContext.newPage()
    await loginWithPasskeyLocked(page, role, requirePhone(settings, role))
    // Write, then rename: a worker reading the file meanwhile never sees half of it.
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(await browserContext.storageState()))
    await rename(temporary, file)
  } finally {
    await browserContext.close()
  }
}
