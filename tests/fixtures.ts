import {
  test as base,
  type APIRequestContext,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type TestDetails
} from '@playwright/test'
import { loginWithPasskey } from '../src/auth/passkey-login'
import { liveStorageState, type SessionContext } from '../src/auth/session-state'
import { Role } from '../src/config/enum'
import { pinUiPreferences } from '../src/config/locale'
import { loadSettings, requirePhone, type Settings } from '../src/config/settings'
import { CleanupRegistry } from '../src/data/cleanup-registry'
import { parseCaseId } from '../src/utils/case-id'

export { expect } from '../src/assertions'

// The pytest conftest.py of this framework. Worker-scoped fixtures live once per worker
// process (≈ session scope per xdist worker); test-scoped ones are fresh for every test.
interface WorkerFixtures {
  settings: Settings
  runId: string
}

interface TestFixtures {
  // The project's context options (baseURL, locale, timezone, viewport...) for contexts the
  // fixtures create themselves. Playwright's own `contextOptions` holds only the extras.
  newContextOptions: BrowserContextOptions
  // What the role fixtures need to check a role's saved session, and to renew it when TClock
  // has ended it. Every role fixture starts with a live session.
  sessionContext: SessionContext
  operatorPage: Page
  employeePage: Page
  // A separate, freshly logged-in session, for cases that test login, logout or expiry.
  // Its login ends the shared operator session (one session per user), so it requires @serial.
  freshOperatorPage: Page
  operatorApi: APIRequestContext
  employeeApi: APIRequestContext
  anonymousApi: APIRequestContext
  cleanup: CleanupRegistry
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  // Auto: every worker validates the environment (BASE_URL allowlist included) first.
  settings: [
    // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take an object pattern
    async ({}, use) => {
      await use(loadSettings())
    },
    { scope: 'worker', auto: true }
  ],

  runId: [
    async ({ settings }, use) => {
      const runId = settings.runId ?? process.env.RUN_ID
      if (!runId) throw new Error('RUN_ID is not set; playwright.config.ts sets it for every run')
      await use(runId)
    },
    { scope: 'worker' }
  ],

  // The built-in context, pinned to Hebrew and light mode like every other context here.
  context: async ({ context }, use) => {
    await pinUiPreferences(context)
    await use(context)
  },

  newContextOptions: async (
    {
      contextOptions,
      baseURL,
      locale,
      timezoneId,
      viewport,
      userAgent,
      deviceScaleFactor,
      isMobile,
      hasTouch,
      colorScheme
    },
    use
  ) => {
    await use({
      ...contextOptions,
      baseURL,
      locale,
      timezoneId,
      viewport,
      userAgent,
      deviceScaleFactor,
      isMobile,
      hasTouch,
      colorScheme
    })
  },

  sessionContext: async ({ browser, playwright, newContextOptions, settings }, use) => {
    await use({ browser, request: playwright.request, contextOptions: newContextOptions, settings })
  },

  operatorPage: async ({ sessionContext }, use) => {
    const context = await roleContext(Role.operator, sessionContext)
    await use(await context.newPage())
    await context.close()
  },

  employeePage: async ({ sessionContext }, use) => {
    const context = await roleContext(Role.employee, sessionContext)
    await use(await context.newPage())
    await context.close()
  },

  freshOperatorPage: async ({ browser, newContextOptions, settings }, use, testInfo) => {
    // TClock keeps one session per user, so this login ends the shared operator session that
    // every other test uses. Only a test that runs alone (@serial, --workers=1) may do that;
    // the next test's role fixture logs in again.
    if (!testInfo.tags.includes('@serial')) {
      throw new Error(
        'freshOperatorPage ends the shared operator session: tag the test @serial ' +
          "(testCase('<CASE-ID>', '@serial'))"
      )
    }
    const context = await browser.newContext(newContextOptions)
    await pinUiPreferences(context)
    const page = await context.newPage()
    await loginWithPasskey(page, Role.operator, requirePhone(settings, Role.operator))
    await use(page)
    await context.close()
  },

  operatorApi: async ({ playwright, settings, sessionContext }, use) => {
    const api = await playwright.request.newContext({
      baseURL: settings.baseUrl,
      storageState: await liveStorageState(Role.operator, sessionContext)
    })
    await use(api)
    await api.dispose()
  },

  employeeApi: async ({ playwright, settings, sessionContext }, use) => {
    const api = await playwright.request.newContext({
      baseURL: settings.baseUrl,
      storageState: await liveStorageState(Role.employee, sessionContext)
    })
    await use(api)
    await api.dispose()
  },

  anonymousApi: async ({ playwright, settings }, use) => {
    const api = await playwright.request.newContext({ baseURL: settings.baseUrl })
    await use(api)
    await api.dispose()
  },

  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take an object pattern
  cleanup: async ({}, use) => {
    const registry = new CleanupRegistry()
    await use(registry)
    await registry.runAll()
  }
})

// Test details for one planned case: the `case` annotation the gate traces, the Allure ID,
// and the area tag derived from the ID. testCase('AUTH-UI-001', '@smoke') →
// tags @auth @smoke.
export type ExtraTag = '@smoke' | '@serial' | '@quarantine'

export function testCase(id: string, ...tags: ExtraTag[]): TestDetails {
  const parsed = parseCaseId(id)
  if (!parsed) {
    throw new Error(`"${id}" is not a case ID (<AREA>-<UI|API|E2E>-NNN)`)
  }
  return {
    tag: [`@${parsed.area}`, ...tags],
    annotation: [
      { type: 'case', description: id },
      { type: '@allure.id', description: id }
    ]
  }
}

async function roleContext(role: Role, session: SessionContext): Promise<BrowserContext> {
  const context = await session.browser.newContext({
    ...session.contextOptions,
    storageState: await liveStorageState(role, session)
  })
  await pinUiPreferences(context)
  return context
}
