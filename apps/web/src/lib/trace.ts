// W3C Trace Context generated in the browser, so the tracer starts at the
// user's click rather than at the edge service (ADR-0011).
export function traceparent(): string {
  const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n))
  const hex = (b: Uint8Array) =>
    Array.from(b)
      .map((x) => x.toString(16).padStart(2, '0'))
      .join('')
  return `00-${hex(bytes(16))}-${hex(bytes(8))}-01`
}
