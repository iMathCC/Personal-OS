import { eq, sql } from 'drizzle-orm';
import { newId, strategicGoals } from '@personal-os/db';
import { notFound, conflict } from '@personal-os/domain';
import {
  strategicGoalDtoSchema,
  type CreateStrategicGoalRequest,
  type StrategicGoalDto,
  type UpdateStrategicGoalRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import {
  MANUAL_SOURCE_ID,
  READ_LIMIT,
  type PlanningContext,
  stringList,
  mutationContext,
  assertVersion,
  audit,
} from './context';
import { findVisionById } from './vision';

interface StrategicGoalJoinRow {
  id: string;
  goalId: string;
  visionId: string | null;
  horizon: 'short' | 'medium' | 'long';
  importance: number;
  reviewCadenceDays: number;
  title: string;
  status: string;
  priority: number;
  progressPercent: number | null;
  targetDate: string | null;
  areaId: string;
  resultsJson: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export function strategicGoalToDto(row: StrategicGoalJoinRow): StrategicGoalDto {
  return strategicGoalDtoSchema.parse({
    goalId: row.goalId,
    visionId: row.visionId,
    areaId: row.areaId,
    horizon: row.horizon,
    importance: row.importance,
    reviewCadenceDays: row.reviewCadenceDays,
    results: stringList(row.resultsJson),
    title: row.title,
    declaredPriority: row.priority,
    goalStatus: row.status,
    progressPercent: row.progressPercent,
    targetDate: row.targetDate,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export async function listStrategicGoals(ctx: PlanningContext): Promise<StrategicGoalDto[]> {
  const rows = (await ctx.db.all(sql`
    SELECT s.id AS "id", s.goal_id AS "goalId", s.vision_id AS "visionId", s.horizon AS "horizon",
      s.importance AS "importance", s.review_cadence_days AS "reviewCadenceDays",
      s.results_json AS "resultsJson", s.version AS "version", s.created_at AS "createdAt", s.updated_at AS "updatedAt",
      g.title AS "title", g.status AS "status", g.priority AS "priority",
      g.manual_progress AS "progressPercent", g.target_date AS "targetDate", g.area_id AS "areaId"
    FROM strategic_goals s
    INNER JOIN goals g ON g.id = s.goal_id
    WHERE g.deleted_at IS NULL
    ORDER BY s.importance DESC, g.priority DESC, g.title ASC
    LIMIT ${READ_LIMIT}
  `)) as StrategicGoalJoinRow[];
  return rows.map(strategicGoalToDto);
}

interface GoalBaseRow {
  id: string;
  title: string;
  areaId: string;
  status: string;
  priority: number;
  targetDate: string | null;
  progressPercent: number | null;
}

async function findGoalBase(ctx: PlanningContext, id: string): Promise<GoalBaseRow | undefined> {
  const rows = (await ctx.db.all(sql`
    SELECT id, title, area_id AS "areaId", status, priority,
      target_date AS "targetDate", manual_progress AS "progressPercent"
    FROM goals WHERE id = ${id} AND deleted_at IS NULL LIMIT 1
  `)) as GoalBaseRow[];
  return rows[0];
}

export async function createStrategicGoal(
  ctx: PlanningContext,
  request: MutatingRequest,
  input: CreateStrategicGoalRequest,
): Promise<IdempotentResult> {
  const goalBase = await findGoalBase(ctx, input.goalId);
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if (goalBase === undefined) throw notFound('Objetivo não encontrado.');
        const existing = await ctx.db
          .select({ id: strategicGoals.id })
          .from(strategicGoals)
          .where(eq(strategicGoals.goalId, input.goalId))
          .limit(1);
        if (existing.length > 0) throw conflict('Objetivo já possui camada estratégica.');
        if (input.visionId !== undefined && input.visionId !== null) {
          await findVisionOr404(ctx, input.visionId);
        }
      },
    },
    ({ opId, now }) => {
      if (goalBase === undefined) throw notFound('Objetivo não encontrado.');
      const id = newId();
      const resultsJson = JSON.stringify(input.results ?? []);
      const row: StrategicGoalJoinRow = {
        id,
        goalId: input.goalId,
        visionId: input.visionId ?? null,
        horizon: input.horizon ?? 'medium',
        importance: input.importance ?? 3,
        reviewCadenceDays: input.reviewCadenceDays ?? 90,
        resultsJson,
        title: goalBase.title,
        status: goalBase.status,
        priority: goalBase.priority,
        progressPercent: goalBase.progressPercent,
        targetDate: goalBase.targetDate,
        areaId: goalBase.areaId,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      return {
        status: 201 as const,
        bodyJson: envelope(ctx.requestId, strategicGoalToDto(row)),
        statements: [
          sql`INSERT INTO strategic_goals
            (id, goal_id, vision_id, horizon, importance, review_cadence_days, results_json, source_id, version, created_operation_id, created_at, updated_at)
            VALUES (${id}, ${input.goalId}, ${row.visionId}, ${row.horizon}, ${row.importance}, ${row.reviewCadenceDays},
              ${resultsJson}, ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
          audit('strategic_goal', id, 'create', ctx, {
            goalId: input.goalId,
            importance: row.importance,
          }),
        ],
      };
    },
  );
}

async function findVisionOr404(ctx: PlanningContext, id: string): Promise<void> {
  if ((await findVisionById(ctx.db, id)) === undefined) throw notFound('Visão não encontrada.');
}

export async function updateStrategicGoal(
  ctx: PlanningContext,
  request: MutatingRequest,
  goalId: string,
  input: UpdateStrategicGoalRequest,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const current = (
    await ctx.db.select().from(strategicGoals).where(eq(strategicGoals.goalId, goalId)).limit(1)
  )[0];
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if (current === undefined) throw notFound('Objetivo estratégico não encontrado.');
        assertVersion(expectedVersion, current.version, 'Objetivo estratégico foi alterado.');
        if (input.visionId !== undefined && input.visionId !== null) {
          await findVisionOr404(ctx, input.visionId);
        }
      },
    },
    ({ opId, now }) => {
      if (current === undefined) throw notFound('Objetivo estratégico não encontrado.');
      const after = {
        visionId: input.visionId === undefined ? current.visionId : input.visionId,
        horizon: input.horizon ?? current.horizon,
        importance: input.importance ?? current.importance,
        reviewCadenceDays: input.reviewCadenceDays ?? current.reviewCadenceDays,
        resultsJson:
          input.results === undefined ? current.resultsJson : JSON.stringify(input.results),
        version: current.version + 1,
      };
      return {
        status: 200 as const,
        bodyJson: envelope(ctx.requestId, { goalId, ...after }),
        // Quem perde a corrida de versão aborta o lote inteiro (409), sem auditoria.
        assertChangedAt: [0],
        statements: [
          sql`UPDATE strategic_goals SET vision_id = ${after.visionId}, horizon = ${after.horizon}, importance = ${after.importance},
            review_cadence_days = ${after.reviewCadenceDays}, results_json = ${after.resultsJson},
            version = ${after.version}, updated_operation_id = ${opId}, updated_at = ${now}
            WHERE id = ${current.id} AND version = ${current.version}`,
          audit(
            'strategic_goal',
            current.id,
            'update',
            ctx,
            { importance: after.importance },
            { importance: current.importance },
          ),
        ],
      };
    },
  );
}
