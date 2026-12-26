import { auditStatement, type Database } from '@personal-os/db';
import { localDateFor, validationError, conflict } from '@personal-os/domain';
import type { MutatingRequest } from '../goals/service';

export const MANUAL_SOURCE_ID = 'src_manual';

export const READ_LIMIT = 200;

export const MAX_SNAPSHOT_CHARS = 200_000;

export interface PlanningContext {
  db: Database;
  requestId: string;
  subject: string;
  ipHash: string | null;
  now: string;
  timezone: string;
}

export function todayFor(ctx: PlanningContext): string {
  const ms = Date.parse(ctx.now);
  if (Number.isNaN(ms)) throw validationError('Instante da requisição inválido.');
  return localDateFor(ms, ctx.timezone);
}

export function parseArray(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Conteúdo inválido no banco é tratado como vazio, sem expor o erro cru.
  }
  return {};
}

export function stringList(value: string): string[] {
  return parseArray(value).filter((item): item is string => typeof item === 'string');
}

export function mutationContext(ctx: PlanningContext, request: MutatingRequest) {
  return {
    db: ctx.db,
    subject: ctx.subject,
    method: request.method,
    path: request.path,
    query: request.query,
    clientKey: request.clientKey,
    rawBody: request.rawBody,
    now: ctx.now,
  };
}

export function assertVersion(expected: number | undefined, actual: number, message: string): void {
  if (expected === undefined || expected !== actual) throw conflict(message);
}

type AuditAction =
  | 'create'
  | 'update'
  | 'delete'
  | 'login'
  | 'logout'
  | 'setup'
  | 'recovery'
  | 'passkey_add'
  | 'session_revoke';

/**
 * Auditoria incondicional: toda edição com `before` precisa declarar
 * `assertChangedAt` no UPDATE. O guard aborta o lote quando nada mudou e, por
 * rodar logo após o UPDATE, zera o `changes()` de que o modo condicional de
 * `auditStatement` depende.
 */
export function audit(
  entityType: string,
  entityId: string,
  action: AuditAction,
  ctx: PlanningContext,
  after: unknown,
  before?: unknown,
) {
  return auditStatement({
    entityType,
    entityId,
    action,
    actorType: 'user',
    actorId: ctx.subject,
    ...(before === undefined ? {} : { beforeJson: JSON.stringify(before) }),
    afterJson: JSON.stringify(after),
    requestId: ctx.requestId,
    ipHash: ctx.ipHash,
  });
}
