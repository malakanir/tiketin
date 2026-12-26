import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

test('checkout displays the selected section price for a non-default hold', async (t) => {
  // Load through Vite so import.meta.env in the real API module is defined.
  const vite = await createServer({
    appType: 'custom',
    logLevel: 'silent',
    server: { middlewareMode: true },
  })
  t.after(() => vite.close())
  const { Checkout } = await vite.ssrLoadModule('/src/components/Checkout.tsx')
  const html = renderToStaticMarkup(
    createElement(Checkout, {
      hold: {
        holdId: '00000000-0000-0000-0000-000000000001',
        state: 'HELD',
        eventId: 'evt-browser-price',
        sectionId: 'ga-premium',
        quantity: 2,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        serverTime: new Date().toISOString(),
      },
      sectionName: 'Premium',
      priceMinor: 350_000,
      paymentToken: 'fixture-payment-token',
      requiresAuthentication: false,
      onAuthenticate: async () => {},
      onPaid: () => {},
      onRelease: () => {},
    }),
  )
  const total = new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
  }).format(700_000)
  assert.ok(html.includes(total), `expected ${total} in checkout`)
})
