export type SectionMode = 'GA' | 'ASSIGNED'

export type EventState =
  'DRAFT' | 'SCHEDULED' | 'ON_SALE' | 'SOLD_OUT' | 'CLOSED'

export type HoldState = 'HELD' | 'SOLD' | 'RELEASED' | 'EXPIRED'

export interface Section {
  id: string
  name: string
  mode: SectionMode
  priceMinor: number
  capacity: number
  sold: number
  held: number
  available: number
}

export interface Event {
  id: string
  title: string
  artistId?: string
  venueId: string
  startsAt: string
  onSaleAt: string
  state: EventState
  sections: Section[]
}

export interface Hold {
  /** Client navigation hint; payments independently resolves hold ownership. */
  accountId?: string
  /** Short-lived payment credential issued with admission. Never logged. */
  paymentToken?: string
  holdId: string
  state: HoldState
  eventId: string
  sectionId: string
  quantity: number
  /** ISO timestamp from the server. Never derive this from the local clock. */
  expiresAt: string
  /** Server clock at the moment of creation, used to correct client skew. */
  serverTime: string
}
