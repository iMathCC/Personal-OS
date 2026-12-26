import {
  analyzeTradeoffs,
  calculateCapacity,
  DEFAULT_PLANNING_WEIGHTS,
  prioritizeItems,
  shiftLocalDate,
  weekStartFor,
  type CapacityCommitment,
} from '@personal-os/domain';
import {
  capacityResultDtoSchema,
  prioritizationDtoSchema,
  strategicAreaDtoSchema,
  strategyDashboardDtoSchema,
  type PlanningCycleDto,
  type StrategyDashboardDto,
} from '@personal-os/shared';
import { dashboardFromDataset } from '../intelligence/service';
import { loadPlanningDashboardSnapshot } from './dashboard-snapshot';
import { READ_LIMIT, type PlanningContext, todayFor } from './context';
import { visionToDto } from './vision';
import { strategicGoalToDto } from './strategic-goals';
import { cycleToDto } from './cycles';
import { allocationsFrom } from './capacity';
import { declaredPriority } from './prioritization';
import { scenarioToDto } from './scenarios';
import { reviewToDto } from './reviews';
export type { PlanningContext } from './context';
export { getVision, listVisionHistory, createVision, updateVision } from './vision';
export { listStrategicAreas, createStrategicArea, updateStrategicArea } from './strategic-areas';
export { listStrategicGoals, createStrategicGoal, updateStrategicGoal } from './strategic-goals';
export { listCycles, getCycle, createCycle, updateCycle, transitionCycle } from './cycles';
export { getCapacityProfile, computeCapacity, saveCapacityProfile } from './capacity';
export { getPrioritization } from './prioritization';
export { simulate, compare, listScenarios, getScenario, createScenario } from './scenarios';
export { getIntelligenceIntegration } from './intelligence';
export { listReviews, getReview, saveReview, updateReview } from './reviews';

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
