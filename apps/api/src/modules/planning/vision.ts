import { eq, sql, type SQL } from 'drizzle-orm';
import { lifeVisionVersions, newId, type Database } from '@personal-os/db';
import { notFound, conflict } from '@personal-os/domain';
import {
  lifeVisionDtoSchema,
  type CreateVisionRequest,
  type LifeVisionDto,
  type UpdateVisionRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import {
  MANUAL_SOURCE_ID,
  type PlanningContext,
  stringList,
  mutationContext,
  assertVersion,
  audit,
} from './context';

interface VisionRow {
  id: string;
  version: number;
  statement: string | null;
  horizonYears: number | null;
  principlesJson: string;
  outcomesJson: string;
  status: 'draft' | 'active' | 'superseded';
  changeNote: string | null;
  supersededBy: string | null;
  versionRow: number;
  sourceId: string;
  createdAt: string;
  updatedAt: string;
}

const VISION_FIELDS = {
  id: lifeVisionVersions.id,
  version: lifeVisionVersions.version,
  statement: lifeVisionVersions.statement,
  horizonYears: lifeVisionVersions.horizonYears,
  principlesJson: lifeVisionVersions.principlesJson,
  outcomesJson: lifeVisionVersions.outcomesJson,
  status: lifeVisionVersions.status,
  changeNote: lifeVisionVersions.changeNote,
  supersededBy: lifeVisionVersions.supersededBy,
  versionRow: lifeVisionVersions.versionRow,
  sourceId: lifeVisionVersions.sourceId,
  createdAt: lifeVisionVersions.createdAt,
  updatedAt: lifeVisionVersions.updatedAt,
} as const;

export function visionToDto(row: VisionRow): LifeVisionDto {
  return lifeVisionDtoSchema.parse({
    id: row.id,
    version: row.version,
    statement: row.statement,
    horizonYears: row.horizonYears,
    principles: stringList(row.principlesJson),
    desiredOutcomes: stringList(row.outcomesJson),
    status: row.status,
    sourceId: row.sourceId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export async function findVisionById(db: Database, id: string): Promise<VisionRow | undefined> {
  const rows = await db
    .select(VISION_FIELDS)
    .from(lifeVisionVersions)
    .where(eq(lifeVisionVersions.id, id))
    .limit(1);
  return rows[0] as VisionRow | undefined;
}

async function activeVision(db: Database): Promise<VisionRow | undefined> {
  const rows = await db
    .select(VISION_FIELDS)
    .from(lifeVisionVersions)
    .where(eq(lifeVisionVersions.status, 'active'))
    .limit(1);
  return rows[0] as VisionRow | undefined;
}

export async function getVision(ctx: PlanningContext): Promise<LifeVisionDto | null> {
  const row = await activeVision(ctx.db);
  return row === undefined ? null : visionToDto(row);
}

export async function listVisionHistory(
  ctx: PlanningContext,
  limit: number,
): Promise<{ items: LifeVisionDto[]; truncated: boolean }> {
  const rows = (await ctx.db
    .select(VISION_FIELDS)
    .from(lifeVisionVersions)
    .orderBy(sql`${lifeVisionVersions.version} DESC, ${lifeVisionVersions.createdAt} DESC`)
    .limit(limit + 1)) as VisionRow[];
  return { items: rows.slice(0, limit).map(visionToDto), truncated: rows.length > limit };
}

function visionValues(input: CreateVisionRequest | UpdateVisionRequest) {
  return {
    statement: input.statement ?? null,
    horizonYears: input.horizonYears ?? null,
    principlesJson: JSON.stringify(input.principles ?? []),
    outcomesJson: JSON.stringify(input.desiredOutcomes ?? []),
  };
}

export async function createVision(
  ctx: PlanningContext,
  request: MutatingRequest,
  input: CreateVisionRequest,
): Promise<IdempotentResult> {
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if ((input.status ?? 'active') === 'active' && (await activeVision(ctx.db)) !== undefined) {
          throw conflict('Já existe visão ativa; atualize a visão para criar nova versão.');
        }
      },
    },
    ({ opId, now }) => {
      const id = newId();
      const values = visionValues(input);
      const row: VisionRow = {
        id,
        version: 1,
        ...values,
        status: input.status ?? 'active',
        changeNote: null,
        supersededBy: null,
        versionRow: 1,
        sourceId: MANUAL_SOURCE_ID,
        createdAt: now,
        updatedAt: now,
      };
      return {
        status: 201 as const,
        bodyJson: envelope(ctx.requestId, visionToDto(row)),
        statements: [
          sql`INSERT INTO life_vision_versions
            (id, version, statement, horizon_years, principles_json, outcomes_json, status, source_id, version_row, created_operation_id, created_at, updated_at)
            VALUES (${id}, 1, ${row.statement}, ${row.horizonYears}, ${row.principlesJson}, ${row.outcomesJson},
              ${row.status}, ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
          audit('life_vision', id, 'create', ctx, { version: 1, status: row.status }),
        ],
      };
    },
  );
}

export async function updateVision(
  ctx: PlanningContext,
  request: MutatingRequest,
  id: string,
  input: UpdateVisionRequest,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const current = await findVisionById(ctx.db, id);
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        const row = await findVisionById(ctx.db, id);
        if (row === undefined) throw notFound('Visão não encontrada.');
        assertVersion(expectedVersion, row.versionRow, 'Visão foi alterada por outra operação.');
        if (row.status === 'superseded') throw conflict('Versão da visão já foi substituída.');
        if (input.status === 'active') {
          const active = await activeVision(ctx.db);
          if (active !== undefined && active.id !== id) {
            throw conflict('Já existe outra visão ativa.');
          }
        }
      },
    },
    ({ opId, now }) => {
      if (current === undefined) throw notFound('Visão não encontrada.');
      const nextId = newId();
      const finalStatus = input.status ?? current.status;
      const values = visionValues({
        statement: input.statement === undefined ? current.statement : input.statement,
        horizonYears: input.horizonYears === undefined ? current.horizonYears : input.horizonYears,
        principles: input.principles ?? stringList(current.principlesJson),
        desiredOutcomes: input.desiredOutcomes ?? stringList(current.outcomesJson),
      });
      const next: VisionRow = {
        ...current,
        ...values,
        id: nextId,
        version: current.version + 1,
        status: finalStatus,
        changeNote: input.changeNote ?? null,
        supersededBy: null,
        versionRow: 1,
        sourceId: MANUAL_SOURCE_ID,
        createdAt: now,
        updatedAt: now,
      };
      // A ordem importa: a FK `superseded_by` exige a nova linha antes do UPDATE,
      // e o índice único de visão ativa exige que a antiga saia do estado ativo
      // antes da nova entrar. O batch mantém as duas etapas atômicas.
      const statements: SQL[] = [
        sql`INSERT INTO life_vision_versions
          (id, version, statement, horizon_years, principles_json, outcomes_json, status, change_note, source_id, version_row, created_operation_id, created_at, updated_at)
          VALUES (${nextId}, ${next.version}, ${next.statement}, ${next.horizonYears}, ${next.principlesJson},
            ${next.outcomesJson}, 'draft', ${next.changeNote}, ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
        sql`UPDATE life_vision_versions SET status = 'superseded', superseded_by = ${nextId}, updated_operation_id = ${opId}, updated_at = ${now} WHERE id = ${id} AND version_row = ${current.versionRow} AND status <> 'superseded'`,
      ];
      if (finalStatus !== 'draft') {
        statements.push(
          sql`UPDATE life_vision_versions SET status = ${finalStatus}, updated_operation_id = ${opId}, updated_at = ${now} WHERE id = ${nextId}`,
        );
      }
      statements.push(
        audit(
          'life_vision',
          id,
          'update',
          ctx,
          { version: next.version, status: next.status },
          { version: current.version, status: current.status },
        ),
        audit('life_vision', nextId, 'create', ctx, {
          version: next.version,
          status: next.status,
        }),
      );
      return {
        status: 201 as const,
        bodyJson: envelope(ctx.requestId, visionToDto(next)),
        // Índice 1 = substituição da versão atual. `version_row` não muda ao substituir,
        // então é o filtro por status que revela quem perdeu a corrida (409).
        assertChangedAt: [1],
        statements,
      };
    },
  );
}
