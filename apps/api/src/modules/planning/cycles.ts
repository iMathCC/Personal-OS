import { eq, sql, type SQL } from 'drizzle-orm';
import { newId, planningCycleReviews, planningCycles } from '@personal-os/db';
import {
  assertCyclePeriod,
  assertCycleTransition,
  cyclesOverlap,
  notFound,
  validationError,
  conflict,
  type CycleStatus,
} from '@personal-os/domain';
import {
  planningCycleDtoSchema,
  type CreateCycleRequest,
  type CycleTransitionRequest,
  type PlanningCycleDto,
  type UpdateCycleRequest,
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

interface CycleJoinRow {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  theme: string | null;
  expectedResultsJson: string;
  priorityProjectsJson: string;
  successCriteriaJson: string;
  status: CycleStatus;
  sourceId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export function cycleToDto(
  row: CycleJoinRow,
  objectives: PlanningCycleDto['objectives'],
  hasReview: boolean,
): PlanningCycleDto {
  return planningCycleDtoSchema.parse({
    id: row.id,
    name: row.name,
    startDate: row.startDate,
    endDate: row.endDate,
    theme: row.theme,
    expectedResults: stringList(row.expectedResultsJson),
    priorityProjects: stringList(row.priorityProjectsJson),
    successCriteria: stringList(row.successCriteriaJson),
    status: row.status,
    objectives,
    hasReview,
    sourceId: row.sourceId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

const CYCLE_FIELDS = {
  id: planningCycles.id,
  name: planningCycles.name,
  startDate: planningCycles.startDate,
  endDate: planningCycles.endDate,
  theme: planningCycles.theme,
  expectedResultsJson: planningCycles.expectedResultsJson,
  priorityProjectsJson: planningCycles.priorityProjectsJson,
  successCriteriaJson: planningCycles.successCriteriaJson,
  status: planningCycles.status,
  sourceId: planningCycles.sourceId,
  version: planningCycles.version,
  createdAt: planningCycles.createdAt,
  updatedAt: planningCycles.updatedAt,
} as const;

async function findCycle(ctx: PlanningContext, id: string): Promise<CycleJoinRow | undefined> {
  const rows = await ctx.db
    .select(CYCLE_FIELDS)
    .from(planningCycles)
    .where(eq(planningCycles.id, id))
    .limit(1);
  return rows[0] as CycleJoinRow | undefined;
}

export async function cycleOr404(ctx: PlanningContext, id: string): Promise<CycleJoinRow> {
  const row = await findCycle(ctx, id);
  if (row === undefined) throw notFound('Ciclo não encontrado.');
  return row;
}

async function objectivesFor(
  ctx: PlanningContext,
  cycleId: string,
): Promise<PlanningCycleDto['objectives']> {
  const rows = (await ctx.db.all(sql`
    SELECT o.goal_id AS "goalId", o.is_priority AS "isPriority", g.title AS "title",
      g.area_id AS "areaId", g.priority AS "declaredPriority"
    FROM planning_cycle_objectives o
    INNER JOIN goals g ON g.id = o.goal_id
    WHERE o.cycle_id = ${cycleId}
    ORDER BY o.is_priority DESC, g.title ASC
    LIMIT ${READ_LIMIT}
  `)) as (Omit<PlanningCycleDto['objectives'][number], 'isPriority'> & { isPriority: number })[];
  // O SQLite guarda booleano como 0/1; o contrato exige booleano.
  return rows.map((row) => ({ ...row, isPriority: row.isPriority === 1 }));
}

async function cycleDto(ctx: PlanningContext, row: CycleJoinRow): Promise<PlanningCycleDto> {
  const [objectives, reviews] = await Promise.all([
    objectivesFor(ctx, row.id),
    ctx.db
      .select({ id: planningCycleReviews.id })
      .from(planningCycleReviews)
      .where(eq(planningCycleReviews.cycleId, row.id))
      .limit(1),
  ]);
  return cycleToDto(row, objectives, reviews.length > 0);
}

async function assertNoIncompatibleOverlap(
  ctx: PlanningContext,
  start: string,
  end: string,
  ignoreId?: string,
): Promise<void> {
  const rows = (await ctx.db
    .select(CYCLE_FIELDS)
    .from(planningCycles)
    .where(sql`${planningCycles.status} IN ('planned','active','paused')`)
    .limit(READ_LIMIT)) as CycleJoinRow[];
  for (const row of rows) {
    if (row.id === ignoreId) continue;
    if (
      cyclesOverlap(
        { startDate: row.startDate, endDate: row.endDate },
        { startDate: start, endDate: end },
      )
    ) {
      throw conflict(`O período sobrepõe o ciclo ativo "${row.name}".`);
    }
  }
}

async function assertGoalsExist(ctx: PlanningContext, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const rows = (await ctx.db.all(sql`
    SELECT id FROM goals
    WHERE id IN (${sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    )}) AND deleted_at IS NULL
    LIMIT ${unique.length}
  `)) as { id: string }[];
  if (rows.length !== unique.length) throw notFound('Um dos objetivos selecionados não existe.');
}

/** Carrega os objetivos selecionados para devolver o DTO completo já na criação. */
async function objectivesForGoals(
  ctx: PlanningContext,
  goalIds: readonly string[],
  priorityGoalIds: readonly string[],
): Promise<PlanningCycleDto['objectives']> {
  const unique = [...new Set(goalIds)];
  if (unique.length === 0) return [];
  const rows = (await ctx.db.all(sql`
    SELECT id AS "goalId", title, area_id AS "areaId", priority AS "declaredPriority"
    FROM goals
    WHERE id IN (${sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    )}) AND deleted_at IS NULL
    ORDER BY title ASC
    LIMIT ${unique.length}
  `)) as Omit<PlanningCycleDto['objectives'][number], 'isPriority'>[];
  if (rows.length !== unique.length) throw notFound('Um dos objetivos selecionados não existe.');
  const priorityIds = new Set(priorityGoalIds);
  return rows
    .map((row) => ({ ...row, isPriority: priorityIds.has(row.goalId) }))
    .sort((a, b) => Number(b.isPriority) - Number(a.isPriority) || a.title.localeCompare(b.title));
}

function assertPrioritySubset(
  goalIds: readonly string[],
  priorityGoalIds: readonly string[],
): void {
  const selected = new Set(goalIds);
  if (priorityGoalIds.some((id) => !selected.has(id))) {
    throw validationError('Metas prioritárias devem estar entre os objetivos do ciclo.');
  }
}

async function assertProjectsExist(ctx: PlanningContext, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const rows = (await ctx.db.all(sql`
    SELECT id FROM projects
    WHERE id IN (${sql.join(
      unique.map((id) => sql`${id}`),
      sql`, `,
    )}) AND deleted_at IS NULL
    LIMIT ${unique.length}
  `)) as { id: string }[];
  if (rows.length !== unique.length) throw notFound('Um dos projetos prioritários não existe.');
}

export async function listCycles(
  ctx: PlanningContext,
  status?: CycleStatus,
  limit: number = READ_LIMIT,
): Promise<PlanningCycleDto[]> {
  const rows = (await ctx.db
    .select(CYCLE_FIELDS)
    .from(planningCycles)
    .where(status === undefined ? undefined : eq(planningCycles.status, status))
    .orderBy(sql`${planningCycles.startDate} DESC`)
    .limit(limit)) as CycleJoinRow[];
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const idList = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
  const objectiveRows = (await ctx.db.all(sql`
    SELECT o.cycle_id AS "cycleId", o.goal_id AS "goalId", o.is_priority AS "isPriority",
      g.title AS "title", g.area_id AS "areaId", g.priority AS "declaredPriority"
    FROM planning_cycle_objectives o
    INNER JOIN goals g ON g.id = o.goal_id
    WHERE o.cycle_id IN (${idList})
    ORDER BY o.cycle_id ASC, o.is_priority DESC, g.title ASC
    LIMIT ${READ_LIMIT * ids.length}
  `)) as (Omit<PlanningCycleDto['objectives'][number], 'isPriority'> & {
    cycleId: string;
    isPriority: number;
  })[];
  const reviewRows = (await ctx.db
    .select({ cycleId: planningCycleReviews.cycleId })
    .from(planningCycleReviews)
    .where(sql`${planningCycleReviews.cycleId} IN (${idList})`)) as { cycleId: string }[];
  const objectivesByCycle = new Map<string, PlanningCycleDto['objectives']>();
  for (const row of objectiveRows) {
    const objectives = objectivesByCycle.get(row.cycleId) ?? [];
    objectives.push({
      goalId: row.goalId,
      isPriority: row.isPriority === 1,
      title: row.title,
      areaId: row.areaId,
      declaredPriority: row.declaredPriority,
    });
    objectivesByCycle.set(row.cycleId, objectives);
  }
  const reviewedCycleIds = new Set(reviewRows.map((row) => row.cycleId));
  return rows.map((row) =>
    cycleToDto(row, objectivesByCycle.get(row.id) ?? [], reviewedCycleIds.has(row.id)),
  );
}

export async function getCycle(ctx: PlanningContext, id: string): Promise<PlanningCycleDto> {
  return cycleDto(ctx, await cycleOr404(ctx, id));
}

export async function createCycle(
  ctx: PlanningContext,
  request: MutatingRequest,
  input: CreateCycleRequest,
): Promise<IdempotentResult> {
  assertCyclePeriod(input.startDate, input.endDate);
  let objectives: PlanningCycleDto['objectives'] = [];
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        await assertNoIncompatibleOverlap(ctx, input.startDate, input.endDate);
        objectives = await objectivesForGoals(
          ctx,
          input.goalIds ?? [],
          input.priorityGoalIds ?? [],
        );
        assertPrioritySubset(input.goalIds ?? [], input.priorityGoalIds ?? []);
        await assertProjectsExist(ctx, input.priorityProjects ?? []);
      },
    },
    ({ opId, now }) => {
      const id = newId();
      const dto = cycleToDto(
        {
          id,
          name: input.name,
          startDate: input.startDate,
          endDate: input.endDate,
          theme: input.theme ?? null,
          expectedResultsJson: JSON.stringify(input.expectedResults ?? []),
          priorityProjectsJson: JSON.stringify(input.priorityProjects ?? []),
          successCriteriaJson: JSON.stringify(input.successCriteria ?? []),
          status: 'planned',
          sourceId: MANUAL_SOURCE_ID,
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
        objectives,
        false,
      );
      const priorityIds = new Set(input.priorityGoalIds ?? []);
      const statements: SQL[] = [
        sql`INSERT INTO planning_cycles
          (id, name, start_date, end_date, theme, expected_results_json, priority_projects_json, success_criteria_json, status, source_id, version, created_operation_id, created_at, updated_at)
          VALUES (${id}, ${input.name}, ${input.startDate}, ${input.endDate}, ${input.theme ?? null},
            ${JSON.stringify(input.expectedResults ?? [])}, ${JSON.stringify(input.priorityProjects ?? [])},
            ${JSON.stringify(input.successCriteria ?? [])}, 'planned', ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
        audit('planning_cycle', id, 'create', ctx, {
          status: 'planned',
          version: 1,
          startDate: input.startDate,
          endDate: input.endDate,
        }),
      ];
      for (const goalId of new Set(input.goalIds ?? [])) {
        statements.push(
          sql`INSERT INTO planning_cycle_objectives (cycle_id, goal_id, is_priority) VALUES (${id}, ${goalId}, ${priorityIds.has(goalId) ? 1 : 0})`,
        );
      }
      return { status: 201 as const, bodyJson: envelope(ctx.requestId, dto), statements };
    },
  );
}

export async function updateCycle(
  ctx: PlanningContext,
  request: MutatingRequest,
  id: string,
  input: UpdateCycleRequest,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const current = await cycleOr404(ctx, id);
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if (current.status === 'completed' || current.status === 'cancelled') {
          throw conflict('Ciclo encerrado não pode ser editado.');
        }
        assertVersion(expectedVersion, current.version, 'Ciclo foi alterado por outra operação.');
        const start = input.startDate ?? current.startDate;
        const end = input.endDate ?? current.endDate;
        assertCyclePeriod(start, end);
        await assertNoIncompatibleOverlap(ctx, start, end, id);
        await assertGoalsExist(ctx, input.goalIds ?? []);
        await assertGoalsExist(ctx, input.priorityGoalIds ?? []);
        if (input.priorityGoalIds !== undefined) {
          const goalIds =
            input.goalIds ?? (await objectivesFor(ctx, id)).map((objective) => objective.goalId);
          assertPrioritySubset(goalIds, input.priorityGoalIds);
        }
        await assertProjectsExist(ctx, input.priorityProjects ?? []);
      },
    },
    ({ opId, now }) => {
      const after: CycleJoinRow = {
        ...current,
        name: input.name ?? current.name,
        startDate: input.startDate ?? current.startDate,
        endDate: input.endDate ?? current.endDate,
        theme: input.theme === undefined ? current.theme : input.theme,
        expectedResultsJson:
          input.expectedResults === undefined
            ? current.expectedResultsJson
            : JSON.stringify(input.expectedResults),
        priorityProjectsJson:
          input.priorityProjects === undefined
            ? current.priorityProjectsJson
            : JSON.stringify(input.priorityProjects),
        successCriteriaJson:
          input.successCriteria === undefined
            ? current.successCriteriaJson
            : JSON.stringify(input.successCriteria),
        version: current.version + 1,
        updatedAt: now,
      };
      const statements: SQL[] = [
        sql`UPDATE planning_cycles SET name = ${after.name}, start_date = ${after.startDate}, end_date = ${after.endDate},
          theme = ${after.theme}, expected_results_json = ${after.expectedResultsJson},
          priority_projects_json = ${after.priorityProjectsJson}, success_criteria_json = ${after.successCriteriaJson},
          version = ${after.version}, updated_operation_id = ${opId}, updated_at = ${now}
          WHERE id = ${id} AND version = ${current.version}`,
        audit(
          'planning_cycle',
          id,
          'update',
          ctx,
          {
            status: after.status,
            version: after.version,
            startDate: after.startDate,
            endDate: after.endDate,
          },
          { status: current.status, version: current.version },
        ),
      ];
      if (input.goalIds !== undefined) {
        statements.push(sql`DELETE FROM planning_cycle_objectives WHERE cycle_id = ${id}`);
        const priorityIds = new Set(input.priorityGoalIds ?? []);
        for (const goalId of new Set(input.goalIds)) {
          statements.push(
            sql`INSERT INTO planning_cycle_objectives (cycle_id, goal_id, is_priority) VALUES (${id}, ${goalId}, ${priorityIds.has(goalId) ? 1 : 0})`,
          );
        }
      } else if (input.priorityGoalIds !== undefined) {
        // Só as prioridades mudam; o guard de versão garante que as metas validadas
        // são as mesmas que estão gravadas.
        statements.push(
          sql`UPDATE planning_cycle_objectives SET is_priority = 0 WHERE cycle_id = ${id}`,
        );
        for (const goalId of new Set(input.priorityGoalIds)) {
          statements.push(
            sql`UPDATE planning_cycle_objectives SET is_priority = 1 WHERE cycle_id = ${id} AND goal_id = ${goalId}`,
          );
        }
      }
      return {
        status: 200 as const,
        bodyJson: envelope(ctx.requestId, {
          id,
          name: after.name,
          startDate: after.startDate,
          endDate: after.endDate,
          version: after.version,
          status: after.status,
        }),
        // Quem perde a corrida de versão aborta o lote inteiro (409): sem auditoria e
        // sem regravar as metas do ciclo.
        assertChangedAt: [0],
        statements,
      };
    },
  );
}

export async function transitionCycle(
  ctx: PlanningContext,
  request: MutatingRequest,
  id: string,
  input: CycleTransitionRequest,
  expectedVersion: number | undefined,
): Promise<IdempotentResult> {
  const current = await cycleOr404(ctx, id);
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        assertVersion(expectedVersion, current.version, 'Ciclo foi alterado por outra operação.');
        assertCycleTransition(current.status, input.status);
        if (input.status === 'active')
          await assertNoIncompatibleOverlap(ctx, current.startDate, current.endDate, id);
      },
    },
    ({ opId, now }) => {
      const after = {
        ...current,
        status: input.status,
        version: current.version + 1,
        updatedAt: now,
      };
      return {
        status: 200 as const,
        bodyJson: envelope(ctx.requestId, { id, status: after.status, version: after.version }),
        // Quem perde a corrida de versão aborta o lote inteiro (409), sem auditoria.
        assertChangedAt: [0],
        statements: [
          sql`UPDATE planning_cycles SET status = ${after.status}, version = ${after.version},
            updated_operation_id = ${opId}, updated_at = ${now} WHERE id = ${id} AND version = ${current.version}`,
          audit(
            'planning_cycle',
            id,
            'update',
            ctx,
            { status: after.status },
            { status: current.status },
          ),
        ],
      };
    },
  );
}
