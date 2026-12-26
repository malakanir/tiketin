import type { Page, Route } from '@playwright/test'

export const EVENT_ID = 'evt-browser-evidence'
export const HOLD_ID = '00000000-0000-0000-0000-00000000b001'
export const PAYMENT_TOKEN = 'browser-fixture-payment-token'
export const SERVER_TIME_MS = Date.parse('2026-06-01T12:00:00.000Z')
export const HOLD_TTL_MS = 10 * 60 * 1000

interface Charge {
  chargeId: string
  holdId: string
  amountMinor: number
  idempotencyKey: string
}

interface ApiOptions {
  admissionRejections?: number
  clientSkewMs?: number
  dropFirstChargeResponse?: boolean
  pauseFirstHold?: boolean
}

interface HoldRequest {
  idempotencyKey: string
  admissionToken: string
}

interface ChargeRequest {
  idempotencyKey: string
  authorization: string
}

async function json(
  route: Route,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers,
    body: JSON.stringify(body),
  })
}

/**
 * Deterministic API boundary for real-browser tests. This is deliberately not a
 * service implementation: it proves browser behavior, not backend correctness.
 */
export async function installPurchaseApi(
  page: Page,
  options: ApiOptions = {},
) {
  let serverNowMs = SERVER_TIME_MS
  let holdCreatedServerTimeMs: number | null = null
  let holdExpiresAtMs: number | null = null
  let holdState: 'NONE' | 'HELD' | 'SOLD' | 'EXPIRED' = 'NONE'
  let holdAccountId = ''
  let admissionAttempts = 0
  let droppedChargeResponse = false
  let releasePausedHold: (() => void) | undefined
  const errors: string[] = []
  const holdRequests: HoldRequest[] = []
  const chargeRequests: ChargeRequest[] = []
  const ledger = new Map<string, Charge>()
  let catalogRequests = 0
  let confirmationRequests = 0

  function expireIfNeeded() {
    if (
      holdState === 'HELD' &&
      holdExpiresAtMs !== null &&
      serverNowMs >= holdExpiresAtMs
    )
      holdState = 'EXPIRED'
  }

  function event() {
    expireIfNeeded()
    const held = holdState === 'HELD'
    const sold = holdState === 'SOLD'
    return {
      id: EVENT_ID,
      title: 'Browser Evidence Live',
      venueId: 'venue-browser',
      startsAt: new Date(SERVER_TIME_MS + 86_400_000).toISOString(),
      onSaleAt: new Date(SERVER_TIME_MS - 60_000).toISOString(),
      state: 'ON_SALE',
      sections: [
        {
          id: 'ga-browser',
          name: 'General Admission',
          mode: 'GA',
          priceMinor: 250_000,
          capacity: 25,
          sold: sold ? 2 : 0,
          held: held ? 2 : 0,
          available: held || sold ? 23 : 25,
        },
      ],
    }
  }

  function hold() {
    if (holdCreatedServerTimeMs === null || holdExpiresAtMs === null)
      throw new Error('hold timestamps requested before hold creation')
    return {
      holdId: HOLD_ID,
      state: 'HELD',
      eventId: EVENT_ID,
      sectionId: 'ga-browser',
      quantity: 2,
      expiresAt: new Date(holdExpiresAtMs).toISOString(),
      serverTime: new Date(holdCreatedServerTimeMs).toISOString(),
    }
  }

  await page.route(/\/api\/(catalog|admission|inventory|payments)(?:[/?]|$)/, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace(/^\/api/, '')
    const headers = request.headers()
    try {
      if (request.method() === 'GET' && path === '/catalog/events') {
        catalogRequests += 1
        await json(route, 200, [event()])
        return
      }
      if (
        request.method() === 'GET' &&
        path === `/catalog/events/${EVENT_ID}`
      ) {
        catalogRequests += 1
        await json(route, 200, event())
        return
      }
      if (request.method() === 'POST' && path === '/admission') {
        admissionAttempts += 1
        if (admissionAttempts <= (options.admissionRejections ?? 0)) {
          await json(
            route,
            429,
            { code: 'QUEUE_WAIT', message: 'Wait for admission.' },
            { 'Retry-After': '15' },
          )
          return
        }
        holdAccountId = headers['x-account-id'] ?? ''
        await json(route, 200, {
          token: 'browser-admission-token',
          paymentToken: PAYMENT_TOKEN,
        })
        return
      }
      if (
        request.method() === 'POST' &&
        path === `/inventory/events/${EVENT_ID}/holds`
      ) {
        holdRequests.push({
          idempotencyKey: headers['idempotency-key'] ?? '',
          admissionToken: headers['x-admission-token'] ?? '',
        })
        if (options.pauseFirstHold && holdRequests.length === 1) {
          await new Promise<void>((resolve) => {
            releasePausedHold = resolve
          })
        }
        if (!holdAccountId || !headers['idempotency-key'])
          throw new Error('hold request omitted account or idempotency key')
        holdState = 'HELD'
        holdCreatedServerTimeMs =
          (await page.evaluate(() => Date.now())) - (options.clientSkewMs ?? 0)
        holdExpiresAtMs = holdCreatedServerTimeMs + HOLD_TTL_MS
        serverNowMs = holdCreatedServerTimeMs
        await json(route, 201, hold())
        return
      }
      if (request.method() === 'POST' && path === '/payments/charges') {
        const idempotencyKey = headers['idempotency-key'] ?? ''
        const authorization = headers.authorization ?? ''
        const body = request.postDataJSON() as {
          holdId: string
          amountMinor: number
          currency: string
        }
        chargeRequests.push({ idempotencyKey, authorization })
        // The key indexes the ledger. A changed retry key creates another
        // charge, making the duplicate-retry regression assertion meaningful.
        let charge = ledger.get(idempotencyKey)
        if (!charge) {
          charge = {
            chargeId: `charge-${ledger.size + 1}`,
            holdId: body.holdId,
            amountMinor: body.amountMinor,
            idempotencyKey,
          }
          ledger.set(idempotencyKey, charge)
        }
        if (options.dropFirstChargeResponse && !droppedChargeResponse) {
          droppedChargeResponse = true
          // Commit first, then drop the response: this is the ambiguous network
          // failure for which retrying with the same key must be safe.
          await route.abort('failed')
          return
        }
        await json(route, 200, charge)
        return
      }
      if (
        request.method() === 'POST' &&
        path === `/inventory/holds/${HOLD_ID}/confirm`
      ) {
        confirmationRequests += 1
        if (headers['idempotency-key'] !== `confirm-${HOLD_ID}`)
          throw new Error('confirmation idempotency key changed')
        holdState = 'SOLD'
        await route.fulfill({ status: 204 })
        return
      }
      errors.push(`${request.method()} ${url.pathname}`)
      await json(route, 500, { code: 'UNEXPECTED_TEST_REQUEST' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(message)
      if (!route.request().isNavigationRequest()) {
        await route
          .fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'INVALID_TEST_REQUEST', message }),
          })
          .catch(() => {})
      }
    }
  })

  return {
    errors,
    holdRequests,
    chargeRequests,
    ledger,
    releasePausedHold() {
      releasePausedHold?.()
    },
    async fastForward(ms: number) {
      serverNowMs += ms
      await page.clock.fastForward(ms)
    },
    snapshot() {
      expireIfNeeded()
      return {
        holdState,
        serverNowMs,
        expiresAtMs: holdExpiresAtMs,
        available: event().sections[0]!.available,
        admissionAttempts,
        catalogRequests,
        confirmationRequests,
      }
    },
  }
}

export type PurchaseApi = Awaited<ReturnType<typeof installPurchaseApi>>
