import { sql, type SQL } from 'drizzle-orm';
import { auditStatement, newId, type Database } from '@personal-os/db';
import { conflict, notFound, validationError } from '@personal-os/domain';
import {
  parsePersonalRecordData,
  type PersonalRecordDto,
  type PersonalRecordKind,
} from '@personal-os/shared';
import { envelope, type MutatingRequest } from '../goals/service';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';

export type { MutatingRequest };

export interface PersonalRecordContext {
  db: Database;
  requestId: string;
  subject: string;
  ipHash: string | null;
  now: string;
}

interface Row {
  key: string;
  kind: PersonalRecordKind;
  data: string;
  version: number;
  updatedAt: string;
  status: string;
}

const LIST_LIMIT = 1000;

export async function listPersonalRecords(
  ctx: PersonalRecordContext,
  kind: PersonalRecordKind,
): Promise<PersonalRecordDto[]> {
  const rows = (await ctx.db.all(sql`
    SELECT ref_id AS "key", kind, data, version, updated_at AS "updatedAt", status
    FROM personal_records WHERE kind = ${kind} AND status = 'active'
    ORDER BY updated_at DESC LIMIT ${LIST_LIMIT}
  `)) as Row[];
  return rows.map((row) => ({
    key: row.key,
    kind: row.kind,
    data: JSON.parse(row.data) as Record<string, unknown>,
    version: Number(row.version),
    updatedAt: row.updatedAt,
  }));
}

async function findRow(ctx: PersonalRecordContext, kind: string, key: string) {
  const rows = (await ctx.db.all(sql`
    SELECT ref_id AS "key", kind, data, version, updated_at AS "updatedAt", status
    FROM personal_records WHERE kind = ${kind} AND ref_id = ${key} LIMIT 1
  `)) as Row[];
  return rows[0];
}

/**
 * Registro ativo só muda com a versão atual. Criar e reativar não exigem versão, mas uma versão
 * enviada precisa valer: quem editava algo removido em outra aba não o recria sem perceber.
 */
function assertVersion(existing: Row | undefined, expected: number | undefined): void {
  if (expected === undefined && existing?.status !== 'active') return;
  if (existing === undefined || Number(existing.version) !== expected) {
    throw conflict('Registro foi alterado por outra operação.');
  }
}

function base(ctx: PersonalRecordContext, request: MutatingRequest) {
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

/** Cria ou substitui o registro (reativa se estava arquivado). Gravação idempotente. */
export async function savePersonalRecord(
  ctx: PersonalRecordContext,
  request: MutatingRequest,
  kind: PersonalRecordKind,
  key: string,
  rawData: unknown,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const parsed = parsePersonalRecordData(kind, rawData);
  if (!parsed.success) throw validationError('Dados do registro inválidos.');
  const dataJson = JSON.stringify(parsed.data);
  let existing: Row | undefined;

  return executeIdempotent(
    {
      ...base(ctx, request),
      validate: async () => {
        existing = await findRow(ctx, kind, key);
        assertVersion(existing, expectedVersion);
      },
    },
    ({ opId, now }) => {
      const version = (existing?.version ?? 0) + 1;
      const id = newId();
      const statements: SQL[] =
        existing === undefined
          ? [
              sql`INSERT INTO personal_records (id, kind, ref_id, data, status, version, created_operation_id, created_at, updated_at)
                VALUES (${id}, ${kind}, ${key}, ${dataJson}, 'active', 1, ${opId}, ${now}, ${now})`,
            ]
          : [
              sql`UPDATE personal_records SET data = ${dataJson}, status = 'active', version = ${version},
                updated_operation_id = ${opId}, updated_at = ${now}
                WHERE kind = ${kind} AND ref_id = ${key} AND version = ${existing.version}`,
            ];
      statements.push(
        auditStatement({
          entityType: 'personal_record',
          entityId: `${kind}:${key}`,
          action: existing === undefined ? 'create' : 'update',
          actorType: 'user',
          actorId: ctx.subject,
          afterJson: JSON.stringify({ kind, key, version }),
          requestId: ctx.requestId,
          ipHash: ctx.ipHash,
        }),
      );
      return {
        status: existing === undefined ? (201 as const) : (200 as const),
        bodyJson: envelope(ctx.requestId, { kind, key, version }),
        statements,
        // O lote aborta se outra gravação chegou antes; por isso a auditoria é incondicional.
        assertChangedAt: existing === undefined ? [] : [0],
      };
    },
  );
}

/** Arquivamento lógico: o registro some das listas, mas permanece no banco e na exportação. */
export async function archivePersonalRecord(
  ctx: PersonalRecordContext,
  request: MutatingRequest,
  kind: PersonalRecordKind,
  key: string,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  let existing: Row | undefined;
  return executeIdempotent(
    {
      ...base(ctx, request),
      validate: async () => {
        existing = await findRow(ctx, kind, key);
        if (existing === undefined || existing.status !== 'active') {
          throw notFound('Registro não encontrado.');
        }
        assertVersion(existing, expectedVersion);
      },
    },
    ({ opId, now }) => {
      const version = (existing?.version ?? 0) + 1;
      return {
        status: 200 as const,
        bodyJson: envelope(ctx.requestId, { kind, key, archived: true }),
        statements: [
          sql`UPDATE personal_records SET status = 'archived', version = ${version},
            updated_operation_id = ${opId}, updated_at = ${now}
            WHERE kind = ${kind} AND ref_id = ${key} AND version = ${existing?.version ?? 0}`,
          auditStatement({
            entityType: 'personal_record',
            entityId: `${kind}:${key}`,
            action: 'delete',
            actorType: 'user',
            actorId: ctx.subject,
            afterJson: JSON.stringify({ kind, key, version }),
            requestId: ctx.requestId,
            ipHash: ctx.ipHash,
          }),
        ],
        assertChangedAt: [0],
      };
    },
  );
}
