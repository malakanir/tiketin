import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from './client'
import type { Event, Hold } from '../types/api'

export function useEvents() {
  return useQuery({
    queryKey: ['events'],
    queryFn: () => apiFetch<Event[]>('/catalog/events'),
  })
}

export function useEvent(eventId: string | null) {
  return useQuery({
    queryKey: ['event', eventId],
    queryFn: () => apiFetch<Event>(`/catalog/events/${eventId}`),
    enabled: Boolean(eventId),
    refetchInterval: 5_000,
  })
}

export interface AcquireInput {
  eventId: string
  accountId: string
  sectionId: string
  quantity: number
  admissionToken: string
  /** Reused across retries so a dropped connection cannot create two holds. */
  idempotencyKey: string
}

export function useAcquireHold() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: AcquireInput) =>
      apiFetch<Hold>(`/inventory/events/${input.eventId}/holds`, {
        method: 'POST',
        headers: {
          'Idempotency-Key': input.idempotencyKey,
          'X-Admission-Token': input.admissionToken,
        },
        body: JSON.stringify({
          accountId: input.accountId,
          sectionId: input.sectionId,
          quantity: input.quantity,
        }),
      }),
    onSuccess: (_hold, input) => {
      void qc.invalidateQueries({ queryKey: ['event', input.eventId] })
    },
  })
}

export interface AdmissionInput {
  accountId: string
  authorization?: string
}

export function useAdmission(eventId: string) {
  return useMutation({
    mutationFn: (input: AdmissionInput) =>
      apiFetch<{ token: string; paymentToken: string }>(
        `/admission?eventId=${eventId}`,
        {
          method: 'POST',
          headers: {
            'X-Account-Id': input.accountId,
            ...(input.authorization
              ? { Authorization: input.authorization }
              : {}),
          },
        },
      ),
  })
}

export function useReleaseHold() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({
      holdId,
      idempotencyKey,
    }: {
      holdId: string
      eventId: string
      idempotencyKey: string
    }) =>
      apiFetch<void>(`/inventory/holds/${holdId}/release`, {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
      }),
    onSuccess: (_r, vars) => {
      void qc.invalidateQueries({ queryKey: ['event', vars.eventId] })
    },
  })
}
