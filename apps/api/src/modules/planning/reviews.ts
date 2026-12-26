import { eq, sql } from 'drizzle-orm';
import { newId, planningCycleReviews } from '@personal-os/db';
import {
  buildQuarterlyReviewSnapshot,
  notFound,
  validationError,
  conflict,
} from '@personal-os/domain';
import {
  quarterlyReviewDtoSchema,
  type CreateQuarterlyReviewRequest,
  type QuarterlyReflectionDto,
  type QuarterlyReviewDto,
  type UpdateQuarterlyReviewRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import {
  MANUAL_SOURCE_ID,
  READ_LIMIT,
  MAX_SNAPSHOT_CHARS,
  type PlanningContext,
  parseObject,
  mutationContext,
  assertVersion,
  audit,
} from './context';
import { cycleOr404 } from './cycles';
import { computeCapacity } from './capacity';
import { getPrioritization } from './prioritization';
import { reviewIntelligence } from './intelligence';

function reflectionList(value: string): QuarterlyReflectionDto {
  const object = parseObject(value);
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(object)) {
    if (typeof entry === 'string') output[key] = entry;
  }
  return output as QuarterlyReflectionDto;
}

interface ReviewRow {
  id: string;
  cycleId: string;
  snapshotJson: string;
  reflectionsJson: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export function reviewToDto(row: ReviewRow, cycleName: string): QuarterlyReviewDto {
  return quarterlyReviewDtoSchema.parse({
    id: row.id,
    cycleId: row.cycleId,
    cycleName,
    snapshot: parseObject(row.snapshotJson),
    reflections: reflectionList(row.reflectionsJson),
    status: row.version > 1 ? 'updated' : 'saved',
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export async function listReviews(ctx: PlanningContext): Promise<QuarterlyReviewDto[]> {
  const rows = (await ctx.db.all(sql`
    SELECT r.id AS "id", r.cycle_id AS "cycleId", r.snapshot_json AS "snapshotJson",
      r.reflections_json AS "reflectionsJson", r.version AS "version",
      r.created_at AS "createdAt", r.updated_at AS "updatedAt",
      c.name AS "cycleName"
    FROM planning_cycle_reviews r INNER JOIN planning_cycles c ON c.id = r.cycle_id
    ORDER BY r.updated_at DESC LIMIT ${READ_LIMIT}
  `)) as (ReviewRow & { cycleName: string })[];
  return rows.map((row) => reviewToDto(row, row.cycleName));
}

export async function getReview(
  ctx: PlanningContext,
  cycleId: string,
): Promise<QuarterlyReviewDto | null> {
  const rows = (await ctx.db.all(sql`
    SELECT id, cycle_id AS "cycleId", snapshot_json AS "snapshotJson", reflections_json AS "reflectionsJson",
      version, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM planning_cycle_reviews WHERE cycle_id = ${cycleId} LIMIT 1
  `)) as ReviewRow[];
  const row = rows[0];
  if (row === undefined) return null;
  return reviewToDto(row, (await cycleOr404(ctx, cycleId)).name);
}

export async function saveReview(
  ctx: PlanningContext,
  request: MutatingRequest,
  cycleId: string,
  input: CreateQuarterlyReviewRequest,
): Promise<IdempotentResult> {
  const cycle = await cycleOr404(ctx, cycleId);
  if (cycle.status !== 'completed') {
    throw conflict('Só é possível revisar um ciclo concluído.');
  }
  const [prioritization, capacity] = await Promise.all([
    getPrioritization(ctx, { weekStart: cycle.startDate, asOf: cycle.endDate }),
    computeCapacity(ctx, { weekStart: cycle.startDate }),
  ]);
  const reflections: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.reflections ?? {})) {
    if (typeof value === 'string') reflections[key] = value;
  }
  const snapshot = buildQuarterlyReviewSnapshot({
    cycle: {
      name: cycle.name,
      startDate: cycle.startDate,
      endDate: cycle.endDate,
      theme: cycle.theme,
    },
    items: prioritization.items,
    capacity,
    tradeoffs: prioritization.tradeoffs,
    completedGoalIds: prioritization.items
      .filter((item) => item.progressPercent === 100)
      .map((item) => item.id),
    pendingGoalIds: prioritization.items
      .filter((item) => item.progressPercent !== 100)
      .map((item) => item.id),
    changedGoalIds: [],
    intelligence: await reviewIntelligence(ctx),
    reflections,
    generatedAt: ctx.now,
  });
  const snapshotJson = JSON.stringify(snapshot);
  if (snapshotJson.length > MAX_SNAPSHOT_CHARS)
    throw validationError('Snapshot da revisão excede o limite.');
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        const existing = await ctx.db
          .select({ id: planningCycleReviews.id })
          .from(planningCycleReviews)
          .where(eq(planningCycleReviews.cycleId, cycleId))
          .limit(1);
        if (existing.length > 0) throw conflict('Este ciclo já possui revisão salva.');
      },
    },
    ({ opId, now }) => {
      const id = newId();
      const row: ReviewRow = {
        id,
        cycleId,
        snapshotJson,
        reflectionsJson: JSON.stringify(reflections),
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      return {
        status: 201 as const,
        bodyJson: envelope(ctx.requestId, reviewToDto(row, cycle.name)),
        statements: [
          sql`INSERT INTO planning_cycle_reviews
            (id, cycle_id, snapshot_json, reflections_json, source_id, version, created_operation_id, created_at, updated_at)
            VALUES (${id}, ${cycleId}, ${snapshotJson}, ${row.reflectionsJson}, ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
          audit('planning_cycle_review', id, 'create', ctx, { cycleId, version: 1 }),
        ],
      };
    },
  );
}

export async function updateReview(
  ctx: PlanningContext,
  request: MutatingRequest,
  cycleId: string,
  input: UpdateQuarterlyReviewRequest,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const existing = (
    await ctx.db
      .select()
      .from(planningCycleReviews)
      .where(eq(planningCycleReviews.cycleId, cycleId))
      .limit(1)
  )[0];
  const cycle = await cycleOr404(ctx, cycleId);
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if (existing === undefined) throw notFound('Revisão do ciclo não encontrada.');
        assertVersion(
          expectedVersion,
          existing.version,
          'Revisão foi alterada por outra operação.',
        );
      },
    },
    ({ opId, now }) => {
      if (existing === undefined) throw notFound('Revisão do ciclo não encontrada.');
      const reflections: Record<string, string> = {};
      for (const [key, value] of Object.entries(input.reflections)) {
        if (typeof value === 'string') reflections[key] = value;
      }
      const after = {
        ...existing,
        reflectionsJson: JSON.stringify(reflections),
        version: existing.version + 1,
        updatedAt: now,
      };
      return {
        status: 200 as const,
        bodyJson: envelope(ctx.requestId, reviewToDto(after, cycle.name)),
        // Quem perde a corrida de versão aborta o lote inteiro (409), sem auditoria.
        assertChangedAt: [0],
        statements: [
          sql`UPDATE planning_cycle_reviews SET reflections_json = ${after.reflectionsJson}, version = ${after.version},
            updated_operation_id = ${opId}, updated_at = ${now} WHERE id = ${existing.id} AND version = ${existing.version}`,
          audit(
            'planning_cycle_review',
            existing.id,
            'update',
            ctx,
            { version: after.version },
            { version: existing.version },
          ),
        ],
      };
    },
  );
}
