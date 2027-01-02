import type { Prisma } from '@prisma/client';

/** Port of Laravel AdminAuditLog::record. `subject` is the Laravel model name. */
export async function recordAudit(
  tx: Prisma.TransactionClient, actorId: number, subject: string, subjectId: bigint, action: string, payload: Record<string, unknown> = {},
): Promise<void> {
  await tx.admin_audit_log.create({
    data: { actor_id: BigInt(actorId), subject_type: `App\\Models\\${subject}`, subject_id: subjectId, action, payload: JSON.stringify(payload) },
  });
}
