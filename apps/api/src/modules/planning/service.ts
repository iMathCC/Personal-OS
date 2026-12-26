import { eq, sql } from 'drizzle-orm';
import { newId, planningCycleReviews } from '@personal-os/db';
import {
  analyzeTradeoffs,
  buildQuarterlyReviewSnapshot,
  calculateCapacity,
  DEFAULT_PLANNING_WEIGHTS,
  notFound,
  prioritizeItems,
  shiftLocalDate,
  validationError,
  conflict,
  weekStartFor,
  type CapacityCommitment,
} from '@personal-os/domain';
import {
  capacityResultDtoSchema,
  prioritizationDtoSchema,
  quarterlyReviewDtoSchema,
  strategicAreaDtoSchema,
  strategyDashboardDtoSchema,
  type CreateQuarterlyReviewRequest,
  type PlanningCycleDto,
  type QuarterlyReflectionDto,
  type QuarterlyReviewDto,
  type StrategyDashboardDto,
  type UpdateQuarterlyReviewRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import { dashboardFromDataset } from '../intelligence/service';
import { loadPlanningDashboardSnapshot } from './dashboard-snapshot';
import {
  MANUAL_SOURCE_ID,
  READ_LIMIT,
  MAX_SNAPSHOT_CHARS,
  type PlanningContext,
  todayFor,
  parseObject,
  mutationContext,
  assertVersion,
  audit,
} from './context';
import { visionToDto } from './vision';
import { strategicGoalToDto } from './strategic-goals';
import { cycleToDto, cycleOr404 } from './cycles';
import { allocationsFrom, computeCapacity } from './capacity';
import { declaredPriority, getPrioritization } from './prioritization';
import { scenarioToDto } from './scenarios';
export type { PlanningContext } from './context';
export { getVision, listVisionHistory, createVision, updateVision } from './vision';
export { listStrategicAreas, createStrategicArea, updateStrategicArea } from './strategic-areas';
export { listStrategicGoals, createStrategicGoal, updateStrategicGoal } from './strategic-goals';
export { listCycles, getCycle, createCycle, updateCycle, transitionCycle } from './cycles';
export { getCapacityProfile, computeCapacity, saveCapacityProfile } from './capacity';
export { getPrioritization } from './prioritization';
export { simulate, compare, listScenarios, getScenario, createScenario } from './scenarios';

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

function reviewToDto(row: ReviewRow, cycleName: string): QuarterlyReviewDto {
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

/**
 * Usa o mesmo motor da Inteligência — nunca contagens aproximadas de auditoria —
 * para que visão, capacidade e revisão compartilhem os sinais reais do sistema.
 */
async function intelligenceSignals(ctx: PlanningContext) {
  const integration = await getIntelligenceIntegration(ctx);
  return {
    alerts: integration.alerts,
    recommendations: integration.recommendations,
    sourcesWithData: integration.sourcesWithData,
    truncated: integration.truncated,
    coverage: integration.coverage,
  };
}

async function reviewIntelligence(ctx: PlanningContext) {
  const { alerts, recommendations, sourcesWithData, truncated } = await intelligenceSignals(ctx);
  return { alerts, recommendations, sourcesWithData, truncated };
}

export async function getIntelligenceIntegration(ctx: PlanningContext) {
  const { getDashboard } = await import('../intelligence/service');
  const dashboard = await getDashboard(ctx, { weeks: 4 });
  return {
    alerts: dashboard.alerts.length,
    recommendations: dashboard.recommendations.length,
    coverage: dashboard.coverage.sources.map((source) => source.key),
    sourcesWithData: dashboard.sourcesWithData,
    truncated: dashboard.truncated,
    weeklyReviewWeeks: (await ctx.db.all(
      sql`SELECT week_start AS "weekStart" FROM weekly_reviews ORDER BY week_start DESC LIMIT 10`,
    )) as {
      weekStart: string;
    }[],
    algorithms: dashboard.algorithms,
  };
}

export async function getDashboard(ctx: PlanningContext): Promise<StrategyDashboardDto> {
  const today = todayFor(ctx);
  const weekStart = weekStartFor(today);
  const window = { from: shiftLocalDate(today, -27), to: today };
  const snapshot = await loadPlanningDashboardSnapshot(ctx, window, shiftLocalDate(weekStart, 6));

  const profile = snapshot.profile[0];
  const capacity = capacityResultDtoSchema.parse(
    calculateCapacity({
      weekStart,
      configuredMinutes: profile?.weeklyMinutes ?? 0,
      contingencyPercent: profile?.contingencyPercent ?? 0,
      allocations: profile === undefined ? [] : allocationsFrom(profile.allocationsJson),
      unavailability: snapshot.unavailability.map((row) => ({
        from: row.from,
        to: row.to,
        minutesPerDay: row.minutesPerDay,
      })),
      commitments: snapshot.commitments.map<CapacityCommitment>((row) => ({
        id: row.id,
        title: row.title,
        areaId: row.areaId,
        projectId: row.projectId,
        goalId: row.goalId,
        estimateMinutes: row.estimateMinutes,
        status: row.status,
        blocked: row.blocked === 1,
      })),
    }),
  );

  const areas = snapshot.areas.map((row) => strategicAreaDtoSchema.parse(row));
  const reviewed = new Set(snapshot.cycleReviews.map((row) => row.cycleId));
  const objectivesByCycle = new Map<string, PlanningCycleDto['objectives']>();
  for (const row of snapshot.cycleObjectives) {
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
  const cycles = snapshot.cycles.map((row) =>
    cycleToDto(row, objectivesByCycle.get(row.id) ?? [], reviewed.has(row.id)),
  );

  const items = snapshot.prioritization.map((row) => ({
    id: row.id,
    title: row.title,
    kind: row.kind,
    declaredPriority: declaredPriority(row.declaredPriority),
    importance: row.importance ?? 1,
    dueDate: row.dueDate,
    today,
    progressPercent: row.progressPercent,
    pendingDependencies: row.pendingDependencies,
    minutes: row.minutes,
    availableMinutes:
      capacity.remainingMinutes > 0 ? capacity.remainingMinutes : capacity.availableMinutes,
    risk: row.risk ?? 0,
    contribution: row.contribution ?? 1,
  }));
  const priorities = prioritizeItems(items, DEFAULT_PLANNING_WEIGHTS);
  const prioritization = prioritizationDtoSchema.parse({
    items: priorities,
    tradeoffs: analyzeTradeoffs({
      items: priorities,
      capacity,
      areas: areas.map((area) => ({ areaId: area.areaId, name: area.name })),
    }),
    capacity,
    weights: DEFAULT_PLANNING_WEIGHTS,
    formula:
      'score = Σ(peso_i × fator_i) / Σ(pesos); fatores normalizados em [0,1]. Prioridade declarada nunca é sobrescrita.',
    limitations: [
      'Sugestão determinística, não decisão automática.',
      'Progresso sem registro não é tratado como zero.',
      'Dados insuficientes reduzem a cobertura; não criam precisão.',
    ],
    generatedAt: ctx.now,
  });

  const firstVision = snapshot.vision[0];
  const intelligence = dashboardFromDataset(ctx, { weeks: 4 }, snapshot.intelligence);
  const signals = {
    alerts: intelligence.alerts.length,
    recommendations: intelligence.recommendations.length,
    coverage: intelligence.coverage.sources.map((source) => source.key),
    sourcesWithData: intelligence.sourcesWithData,
    truncated: intelligence.truncated,
  };

  return strategyDashboardDtoSchema.parse({
    date: today,
    timezone: ctx.timezone,
    vision: firstVision === undefined ? null : visionToDto(firstVision),
    areas,
    availableAreas: snapshot.availableAreas,
    availableGoals: snapshot.availableGoals,
    strategicGoals: snapshot.strategicGoals.map(strategicGoalToDto),
    currentCycle: cycles.find((cycle) => cycle.status === 'active') ?? null,
    cycles,
    capacity,
    prioritization,
    scenarios: snapshot.scenarios.map(scenarioToDto),
    reviews: snapshot.reviews.map((row) => reviewToDto(row, row.cycleName)),
    intelligence: signals,
    truncated:
      areas.length >= READ_LIMIT ||
      cycles.length >= READ_LIMIT ||
      snapshot.scenariosTruncated ||
      intelligence.truncated,
    generatedAt: ctx.now,
  });
}
