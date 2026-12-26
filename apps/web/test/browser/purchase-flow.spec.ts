import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  EVENT_ID,
  HOLD_ID,
  HOLD_TTL_MS,
  PAYMENT_TOKEN,
  SERVER_TIME_MS,
  installPurchaseApi,
} from './purchase-api'

async function tabTo(locator: Locator) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await locator.evaluate((element) => element === document.activeElement))
      return
    await locator.page().keyboard.press('Tab')
  }
  await expect(locator).toBeFocused()
}

async function openEventAndSelect(page: Page, quantity = 1) {
  const event = page.getByRole('button', { name: /Browser Evidence Live/ })
  await expect(event).toBeVisible()
  await tabTo(event)
  await page.keyboard.press('Enter')

  const section = page.getByRole('radio', { name: /General Admission/ })
  await expect(section).toBeVisible()
  await tabTo(section)
  await page.keyboard.press('Space')
  await expect(section).toBeChecked()

  if (quantity > 1) {
    const tickets = page.getByRole('combobox', { name: 'Tickets' })
    await tabTo(tickets)
    for (let step = 1; step < quantity; step += 1)
      await page.keyboard.press('ArrowDown')
    await expect(tickets).toHaveValue(String(quantity))
  }

  const submit = page.getByRole('button', { name: 'Get tickets' })
  await tabTo(submit)
  await page.keyboard.press('Enter')
}

async function acquireHold(page: Page, quantity = 1) {
  await openEventAndSelect(page, quantity)
  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible()
}

async function installClock(page: Page, clientSkewMs = 0) {
  await page.clock.install({ time: new Date(SERVER_TIME_MS + clientSkewMs) })
}

for (const clientSkewMs of [-5 * 60 * 1000, 5 * 60 * 1000]) {
  test(`countdown drift is below one second at ${clientSkewMs / 60000} minute client skew`, async ({
    page,
  }) => {
    await installClock(page, clientSkewMs)
    const api = await installPurchaseApi(page, { clientSkewMs })
    await page.goto('/')
    await acquireHold(page)
    await expect(page.locator('.timer strong')).toHaveText(/^(9:59|10:00)$/)

    const elapsedMs = 125_000
    await expect
      .poll(() => api.snapshot().catalogRequests)
      .toBeGreaterThanOrEqual(2)
    await api.fastForward(elapsedMs)

    await expect(page.locator('.timer strong')).toHaveText(/^7:\d{2}$/)
    const observed = await page.locator('.timer strong').evaluate((element) => ({
      rendered: element.textContent,
      browserNowMs: Date.now(),
    }))
    const [minutes = 0, seconds = 0] = observed.rendered!.split(':').map(Number)
    const displayedRemainingMs = (minutes * 60 + seconds) * 1000
    const browserNowMs = observed.browserNowMs
    const correctedServerNowMs = browserNowMs - clientSkewMs
    const expectedRemainingMs =
      api.snapshot().expiresAtMs! - correctedServerNowMs
    const driftMs = Math.abs(displayedRemainingMs - expectedRemainingMs)

    expect(correctedServerNowMs).toBeGreaterThanOrEqual(
      SERVER_TIME_MS + elapsedMs,
    )
    expect(driftMs).toBeLessThan(1000)
    expect(api.errors).toEqual([])
    await test.info().attach('countdown-drift.json', {
      contentType: 'application/json',
      body: JSON.stringify({
        clientSkewMs,
        elapsedMs,
        displayedRemainingMs,
        expectedRemainingMs,
        driftMs,
      }),
    })
  })
}

test('keyboard-only queue, hold, payment and confirmation path', async ({
  page,
}) => {
  await installClock(page)
  const api = await installPurchaseApi(page, { admissionRejections: 1 })
  await page.goto('/')
  await openEventAndSelect(page, 2)

  await expect(
    page.getByRole('heading', { name: 'You are in the queue' }),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Checkout' })).toHaveCount(0)
  const retry = page.getByRole('button', {
    name: 'Check again (suggested in 15s)',
  })
  await tabTo(retry)
  await page.keyboard.press('Enter')

  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible()
  const pay = page.getByRole('button', { name: 'Pay', exact: true })
  await tabTo(pay)
  await page.keyboard.press('Enter')
  await expect(
    page.getByRole('heading', { name: 'You are in', exact: true }),
  ).toBeVisible()
  await expect(page.getByText('2 ticket(s) confirmed.')).toBeVisible()

  expect(api.ledger.size).toBe(1)
  expect(api.ledger.get(`pay-${HOLD_ID}`)?.amountMinor).toBe(500_000)
  expect(api.chargeRequests).toHaveLength(1)
  expect(api.snapshot().holdState).toBe('SOLD')
  expect(api.snapshot().confirmationRequests).toBe(1)
  expect(api.errors).toEqual([])
  const browserStorage = await page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
    ]),
  )
  expect(browserStorage).not.toContain(PAYMENT_TOKEN)
  expect(browserStorage).not.toContain(HOLD_ID)
})

test('expired hold is removed, reports HOLD_EXPIRED, and restores availability', async ({
  page,
}) => {
  await installClock(page)
  const api = await installPurchaseApi(page)
  await page.goto('/')
  await acquireHold(page, 2)
  expect(api.snapshot()).toMatchObject({ holdState: 'HELD', available: 23 })

  await api.fastForward(HOLD_TTL_MS + 1_000)

  await expect(page.getByRole('status')).toContainText('HOLD_EXPIRED')
  await expect(page.getByRole('heading', { name: 'Checkout' })).toHaveCount(0)
  await expect(
    page.getByRole('heading', { name: 'You are in', exact: true }),
  ).toHaveCount(0)
  await expect(page.locator('.timer')).toHaveCount(0)
  await expect(page.getByText(HOLD_ID.slice(0, 8), { exact: true })).toHaveCount(
    0,
  )
  await expect(page.getByText('25 of 25 left')).toBeVisible()
  expect(api.snapshot()).toMatchObject({ holdState: 'EXPIRED', available: 25 })
  expect(api.errors).toEqual([])
})

test('dropped charge response retries with one key and creates one ledger charge', async ({
  page,
}) => {
  await installClock(page)
  const api = await installPurchaseApi(page, { dropFirstChargeResponse: true })
  await page.goto('/')
  await acquireHold(page, 2)
  const pay = page.getByRole('button', { name: 'Pay', exact: true })
  await tabTo(pay)
  await page.keyboard.press('Enter')

  await expect(page.getByRole('alert')).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'You are in', exact: true }),
  ).toHaveCount(0)
  expect(api.chargeRequests).toHaveLength(1)
  expect(api.ledger.size).toBe(1)
  expect(api.snapshot().confirmationRequests).toBe(0)

  await tabTo(pay)
  await page.keyboard.press('Enter')
  await expect(
    page.getByRole('heading', { name: 'You are in', exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)

  expect(api.chargeRequests).toHaveLength(2)
  expect(new Set(api.chargeRequests.map((entry) => entry.idempotencyKey))).toEqual(
    new Set([`pay-${HOLD_ID}`]),
  )
  expect(api.chargeRequests.every((entry) => entry.authorization)).toBe(true)
  expect(api.ledger.size).toBe(1)
  expect([...api.ledger.values()]).toEqual([
    {
      chargeId: 'charge-1',
      holdId: HOLD_ID,
      amountMinor: 500_000,
      idempotencyKey: `pay-${HOLD_ID}`,
    },
  ])
  expect(api.snapshot().confirmationRequests).toBe(1)
  expect(api.errors).toEqual([])
})

test('no hold UI appears before the inventory 201 response', async ({ page }) => {
  await installClock(page)
  const api = await installPurchaseApi(page, { pauseFirstHold: true })
  await page.goto('/')
  await openEventAndSelect(page)

  await expect(page.getByRole('button', { name: 'Requesting…' })).toBeDisabled()
  await expect(page.getByRole('heading', { name: 'Checkout' })).toHaveCount(0)
  await expect(page.locator('.timer')).toHaveCount(0)
  await expect
    .poll(() => api.snapshot().admissionAttempts)
    .toBe(1)
  expect(api.holdRequests).toHaveLength(1)
  expect(api.holdRequests[0]?.admissionToken).toBe('browser-admission-token')

  api.releasePausedHold()
  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible()
  expect(api.errors).toEqual([])
})

test.afterEach(async ({ page }, testInfo) => {
  await testInfo.attach('browser-identity.json', {
    contentType: 'application/json',
    body: JSON.stringify({
      test: testInfo.title,
      origin: new URL(page.url()).origin,
      eventId: EVENT_ID,
      identity: 'local development fixture; no hosted IdP exercised',
    }),
  })
})
