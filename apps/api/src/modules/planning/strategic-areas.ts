import { eq, sql } from 'drizzle-orm';
import { strategicAreaProfiles } from '@personal-os/db';
import { notFound, conflict } from '@personal-os/domain';
import {
  strategicAreaDtoSchema,
  type CreateStrategicAreaRequest,
  type StrategicAreaDto,
  type UpdateStrategicAreaRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import {
  MANUAL_SOURCE_ID,
  READ_LIMIT,
  type PlanningContext,
  mutationContext,
  assertVersion,
  audit,
} from './context';

interface AreaAggregateRow {
  areaId: string;
  key: string;
  name: string;
  description: string | null;
  importance: number;
  status: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  goalCount: number;
  activeGoalCount: number;
}

export async function listStrategicAreas(ctx: PlanningContext): Promise<StrategicAreaDto[]> {
  // Consulta explícita com aliases para manter colunas selecionadas e allowlist.
  const result = (await ctx.db.all(sql`
    SELECT p.area_id AS "areaId", a.key AS "key", a.name AS "name",
      p.description AS "description", p.importance AS "importance", p.status AS "status",
      p.version AS "version", p.created_at AS "createdAt", p.updated_at AS "updatedAt",
      (SELECT COUNT(*) FROM goals g WHERE g.area_id = p.area_id AND g.deleted_at IS NULL) AS "goalCount",
      (SELECT COUNT(*) FROM goals g WHERE g.area_id = p.area_id AND g.deleted_at IS NULL AND g.status = 'active') AS "activeGoalCount"
    FROM strategic_area_profiles p
    INNER JOIN areas a ON a.id = p.area_id
    ORDER BY p.importance DESC, a.name ASC
    LIMIT ${READ_LIMIT}
  `)) as AreaAggregateRow[];
  return result.map((row) => strategicAreaDtoSchema.parse(row));
}

export async function createStrategicArea(
  ctx: PlanningContext,
  request: MutatingRequest,
  input: CreateStrategicAreaRequest,
): Promise<IdempotentResult> {
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        const exists = await ctx.db
          .select({ id: strategicAreaProfiles.areaId })
          .from(strategicAreaProfiles)
          .where(eq(strategicAreaProfiles.areaId, input.areaId))
          .limit(1);
        if (exists.length > 0) throw conflict('Área estratégica já configurada.');
        const area = await ctx.db.all(
          sql`SELECT id FROM areas WHERE id = ${input.areaId} AND deleted_at IS NULL LIMIT 1`,
        );
        if (area.length === 0) throw notFound('Área da vida não encontrada.');
      },
    },
    ({ opId, now }) => {
      const values = {
        areaId: input.areaId,
        description: input.description ?? null,
        importance: input.importance ?? 3,
        status: 'active',
        sourceId: MANUAL_SOURCE_ID,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      return {
        status: 201 as const,
        bodyJson: envelope(ctx.requestId, {
          areaId: values.areaId,
          description: values.description,
          importance: values.importance,
          status: values.status,
          version: values.version,
        }),
        statements: [
          sql`INSERT INTO strategic_area_profiles
            (area_id, description, importance, status, source_id, version, created_operation_id, created_at, updated_at)
            VALUES (${values.areaId}, ${values.description}, ${values.importance}, 'active', ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
          audit('strategic_area', values.areaId, 'create', ctx, {
            importance: values.importance,
            status: 'active',
          }),
        ],
      };
    },
  );
}

export async function updateStrategicArea(
  ctx: PlanningContext,
  request: MutatingRequest,
  areaId: string,
  input: UpdateStrategicAreaRequest,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const current = (
    await ctx.db
      .select()
      .from(strategicAreaProfiles)
      .where(eq(strategicAreaProfiles.areaId, areaId))
      .limit(1)
  )[0];
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if (current === undefined) throw notFound('Área estratégica não encontrada.');
        assertVersion(expectedVersion, current.version, 'Área foi alterada por outra operação.');
      },
    },
    ({ opId, now }) => {
      if (current === undefined) throw notFound('Área estratégica não encontrada.');
      const after = {
        description: input.description === undefined ? current.description : input.description,
        importance: input.importance ?? current.importance,
        status: input.status ?? current.status,
        version: current.version + 1,
      };
      const dto = {
        areaId,
        description: after.description,
        importance: after.importance,
        status: after.status,
        version: after.version,
      };
      return {
        status: 200 as const,
        bodyJson: envelope(ctx.requestId, dto),
        // Quem perde a corrida de versão aborta o lote inteiro (409), sem auditoria.
        assertChangedAt: [0],
        statements: [
          sql`UPDATE strategic_area_profiles SET description = ${after.description}, importance = ${after.importance},
            status = ${after.status}, version = ${after.version}, updated_operation_id = ${opId}, updated_at = ${now}
            WHERE area_id = ${areaId} AND version = ${current.version}`,
          audit(
            'strategic_area',
            areaId,
            'update',
            ctx,
            {
              areaId,
              importance: after.importance,
              status: after.status,
              version: after.version,
            },
            {
              importance: current.importance,
              status: current.status,
            },
          ),
        ],
      };
    },
  );
}
