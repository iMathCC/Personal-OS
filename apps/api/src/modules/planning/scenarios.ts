import { eq, sql } from 'drizzle-orm';
import { newId, planningScenarios } from '@personal-os/db';
import {
  compareScenarios,
  DEFAULT_PLANNING_WEIGHTS,
  notFound,
  PLANNING_ALGORITHMS,
  SCENARIO_LIMITATIONS,
  shiftLocalDate,
  simulateScenario,
  validationError,
  weekStartFor,
  type ScenarioBase,
  type ScenarioChange,
  type ScenarioComparison,
  type SimulationResult,
} from '@personal-os/domain';
import {
  scenarioDtoSchema,
  simulationResultDtoSchema,
  type CreateScenarioRequest,
  type ScenarioChangeDto,
  type ScenarioDto,
  type SimulateRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import {
  MANUAL_SOURCE_ID,
  MAX_SNAPSHOT_CHARS,
  type PlanningContext,
  todayFor,
  parseArray,
  parseObject,
  stringList,
  mutationContext,
  audit,
} from './context';
import { allocationsFrom, loadProfile, loadUnavailability, loadCommitments } from './capacity';
import { loadPrioritizationRows, declaredPriority } from './prioritization';

async function loadScenarioBase(ctx: PlanningContext, weekStart: string): Promise<ScenarioBase> {
  const profile = await loadProfile(ctx);
  const [unavailability, commitments, items] = await Promise.all([
    profile === undefined ? Promise.resolve([]) : loadUnavailability(ctx, profile.id),
    loadCommitments(ctx, shiftLocalDate(weekStart, 6)),
    loadPrioritizationRows(ctx, shiftLocalDate(weekStart, 6)),
  ]);
  const today = todayFor(ctx);
  return {
    today: weekStart > today ? weekStart : today,
    weekStart,
    weeklyMinutes: profile?.weeklyMinutes ?? 0,
    contingencyPercent: profile?.contingencyPercent ?? 0,
    commitments,
    allocations: profile === undefined ? [] : allocationsFrom(profile.allocationsJson),
    unavailability: unavailability.map((row) => ({
      from: row.from,
      to: row.to,
      minutesPerDay: row.minutesPerDay,
    })),
    items: items.map((row) => ({
      id: row.id,
      title: row.title,
      kind: row.kind,
      declaredPriority: declaredPriority(row.declaredPriority),
      importance: row.importance ?? 1,
      dueDate: row.dueDate,
      today,
      progressPercent: row.progressPercent ?? null,
      pendingDependencies: row.pendingDependencies ?? 0,
      minutes: row.minutes ?? null,
      availableMinutes: profile?.weeklyMinutes ?? 0,
      risk: row.risk ?? 0,
      contribution: row.contribution ?? 1,
    })),
  };
}

function assertChanges(changes: readonly ScenarioChangeDto[]): ScenarioChange[] {
  return changes.map((change) => ({
    type: change.type,
    ...(change.goalId === undefined ? {} : { goalId: change.goalId }),
    ...(change.projectId === undefined ? {} : { projectId: change.projectId }),
    ...(change.taskId === undefined ? {} : { taskId: change.taskId }),
    ...(change.areaId === undefined ? {} : { areaId: change.areaId }),
    ...(change.value === undefined ? {} : { value: change.value }),
  }));
}

function simulationDto(result: SimulationResult) {
  return simulationResultDtoSchema.parse(result);
}

export async function simulate(
  ctx: PlanningContext,
  input: SimulateRequest,
): Promise<ReturnType<typeof simulationResultDtoSchema.parse>> {
  const weekStart = input.weekStart ?? weekStartFor(todayFor(ctx));
  const base = await loadScenarioBase(ctx, weekStart);
  return simulationDto(
    simulateScenario(base, assertChanges(input.changes), DEFAULT_PLANNING_WEIGHTS),
  );
}

export async function compare(
  ctx: PlanningContext,
  input: SimulateRequest,
): Promise<ScenarioComparison> {
  const weekStart = input.weekStart ?? weekStartFor(todayFor(ctx));
  const baseState = await loadScenarioBase(ctx, weekStart);
  const base = simulateScenario(baseState, [], DEFAULT_PLANNING_WEIGHTS);
  const scenario = simulateScenario(
    baseState,
    assertChanges(input.changes),
    DEFAULT_PLANNING_WEIGHTS,
  );
  return compareScenarios(base, scenario);
}

interface ScenarioRow {
  id: string;
  name: string;
  hypotheses: string | null;
  changesJson: string;
  weekStart: string;
  resultJson: string;
  limitationsJson: string;
  algorithmVersion: string;
  sourceId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

const SCENARIO_FIELDS = {
  id: planningScenarios.id,
  name: planningScenarios.name,
  hypotheses: planningScenarios.hypotheses,
  changesJson: planningScenarios.changesJson,
  weekStart: planningScenarios.weekStart,
  resultJson: planningScenarios.resultJson,
  limitationsJson: planningScenarios.limitationsJson,
  algorithmVersion: planningScenarios.algorithmVersion,
  sourceId: planningScenarios.sourceId,
  version: planningScenarios.version,
  createdAt: planningScenarios.createdAt,
  updatedAt: planningScenarios.updatedAt,
} as const;

export function scenarioToDto(row: ScenarioRow): ScenarioDto {
  return scenarioDtoSchema.parse({
    id: row.id,
    name: row.name,
    hypotheses: row.hypotheses,
    changes: parseArray(row.changesJson),
    weekStart: row.weekStart,
    result: parseObject(row.resultJson),
    limitations: stringList(row.limitationsJson),
    algorithmVersion: row.algorithmVersion,
    sourceId: row.sourceId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export async function listScenarios(ctx: PlanningContext, limit: number): Promise<ScenarioDto[]> {
  const rows = (await ctx.db
    .select(SCENARIO_FIELDS)
    .from(planningScenarios)
    .orderBy(sql`${planningScenarios.createdAt} DESC`)
    .limit(limit + 1)) as ScenarioRow[];
  return rows.slice(0, limit).map(scenarioToDto);
}

export async function getScenario(ctx: PlanningContext, id: string): Promise<ScenarioDto> {
  const rows = await ctx.db
    .select(SCENARIO_FIELDS)
    .from(planningScenarios)
    .where(eq(planningScenarios.id, id))
    .limit(1);
  if (rows.length === 0) throw notFound('Cenário não encontrado.');
  return scenarioToDto(rows[0] as ScenarioRow);
}

export async function createScenario(
  ctx: PlanningContext,
  request: MutatingRequest,
  input: CreateScenarioRequest,
): Promise<IdempotentResult> {
  const weekStart = input.weekStart ?? weekStartFor(todayFor(ctx));
  const base = await loadScenarioBase(ctx, weekStart);
  const result = simulateScenario(base, assertChanges(input.changes), DEFAULT_PLANNING_WEIGHTS);
  const resultJson = JSON.stringify(simulationDto(result));
  if (resultJson.length > MAX_SNAPSHOT_CHARS)
    throw validationError('Resultado do cenário excede o limite.');
  return executeIdempotent({ ...mutationContext(ctx, request) }, ({ opId, now }) => {
    const id = newId();
    const row: ScenarioRow = {
      id,
      name: input.name,
      hypotheses: input.hypotheses ?? null,
      changesJson: JSON.stringify(input.changes),
      weekStart,
      resultJson,
      limitationsJson: JSON.stringify(SCENARIO_LIMITATIONS),
      algorithmVersion: PLANNING_ALGORITHMS.scenario,
      sourceId: MANUAL_SOURCE_ID,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    return {
      status: 201 as const,
      bodyJson: envelope(ctx.requestId, scenarioToDto(row)),
      statements: [
        sql`INSERT INTO planning_scenarios
            (id, name, hypotheses, changes_json, week_start, result_json, limitations_json, algorithm_version, source_id, version, created_operation_id, created_at, updated_at)
            VALUES (${id}, ${row.name}, ${row.hypotheses}, ${row.changesJson}, ${row.weekStart}, ${row.resultJson},
              ${row.limitationsJson}, ${row.algorithmVersion}, ${MANUAL_SOURCE_ID}, 1, ${opId}, ${now}, ${now})`,
        audit('planning_scenario', id, 'create', ctx, {
          weekStart: row.weekStart,
          algorithmVersion: row.algorithmVersion,
          version: 1,
        }),
      ],
    };
  });
}
