import type { Prisma } from '@prisma/client';

export interface DomainEventInput {
  aggregateType:  string;
  aggregateId:    bigint;
  eventType:      string;
  payload:        Record<string, unknown>;
  idempotencyKey: string;
}

/** Port of Laravel AppendDomainEvent: one outbox row inside the caller's transaction. */
export async function appendDomainEvent(tx: Prisma.TransactionClient, e: DomainEventInput): Promise<void> {
  const now = new Date();
  await tx.domain_events.create({
    data: {
      aggregate_type:  e.aggregateType,
      aggregate_id:    e.aggregateId,
      event_type:      e.eventType,
      event_version:   1,
      payload:         JSON.stringify(e.payload),
      idempotency_key: e.idempotencyKey,
      status:          'pending',
      created_at:      now,
      updated_at:      now,
    },
  });
}
