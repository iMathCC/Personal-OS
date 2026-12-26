import { sql } from 'drizzle-orm';
import {
  analyzeTradeoffs,
  DEFAULT_PLANNING_WEIGHTS,
  prioritizeItems,
  shiftLocalDate,
  weekStartFor,
  type PrioritizationItem,
} from '@personal-os/domain';
import {
  prioritizationDtoSchema,
  type PrioritizationDto,
  type PrioritizationQuery,
  type StrategicAreaDto,
} from '@personal-os/shared';
import { READ_LIMIT, type PlanningContext, todayFor } from './context';
import { listStrategicAreas } from './strategic-areas';
import { computeCapacity } from './capacity';

interface PrioritizationRow {
  id: string;
  title: string;
  kind: 'goal' | 'project';
  declaredPriority: number | string;
  importance: number;
  dueDate: string | null;
  progressPercent: number | null;
  pendingDependencies: number;
  minutes: number | null;
  risk: number;
  contribution: number;
}

export async function loadPrioritizationRows(
  ctx: PlanningContext,
  weekEnd: string,
): Promise<PrioritizationRow[]> {
  const goals = (await ctx.db.all(sql`
    SELECT s.goal_id AS "id", g.title AS "title", g.priority AS "declaredPriority",
      s.importance AS "importance", g.target_date AS "dueDate", g.manual_progress AS "progressPercent",
      (SELECT COUNT(*) FROM goal_milestones m WHERE m.goal_id = g.id AND m.status IN ('pending','in_progress')) AS "pendingDependencies",
      (SELECT SUM(t.estimate_minutes) FROM tasks t WHERE t.goal_id = g.id AND t.deleted_at IS NULL AND t.status NOT IN ('completed','cancelled')) AS "minutes",
      (SELECT COUNT(*) FROM goal_milestones m WHERE m.goal_id = g.id AND m.status = 'pending') AS "risk",
      s.importance AS "contribution", 'goal' AS "kind"
    FROM strategic_goals s INNER JOIN goals g ON g.id = s.goal_id
    WHERE g.deleted_at IS NULL ORDER BY s.goal_id ASC LIMIT ${READ_LIMIT}
  `)) as Array<
    Omit<PrioritizationRow, 'risk' | 'contribution'> & {
      risk: number | null;
      contribution: number | null;
    }
  >;
  const projects = (await ctx.db.all(sql`
    SELECT p.id AS "id", p.title AS "title", p.priority AS "declaredPriority",
      (SELECT MAX(s.importance) FROM project_goals pg JOIN strategic_goals s ON s.goal_id = pg.goal_id WHERE pg.project_id = p.id) AS "importance",
      p.target_date AS "dueDate", NULL AS "progressPercent",
      (SELECT COUNT(*) FROM task_dependencies td JOIN tasks t ON t.id = td.task_id WHERE t.project_id = p.id AND t.deleted_at IS NULL) AS "pendingDependencies",
      (SELECT SUM(t.estimate_minutes) FROM tasks t WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.status NOT IN ('completed','cancelled')) AS "minutes",
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'blocked' AND t.deleted_at IS NULL) AS "risk",
      COALESCE((SELECT MAX(s.importance) FROM project_goals pg JOIN strategic_goals s ON s.goal_id = pg.goal_id WHERE pg.project_id = p.id), 1) AS "contribution",
      'project' AS "kind"
    FROM projects p
    WHERE p.deleted_at IS NULL AND p.status IN ('planned','active','paused')
    ORDER BY p.id ASC LIMIT ${READ_LIMIT}
  `)) as Array<
    Omit<PrioritizationRow, 'importance' | 'contribution'> & {
      importance: number | null;
      contribution: number | null;
    }
  >;
  void weekEnd;
  return [...goals, ...projects].map((row) => ({
    ...row,
    importance: row.importance ?? 1,
    risk: row.risk ?? 0,
    contribution: row.contribution ?? 1,
  }));
}

export function declaredPriority(value: string | number): number {
  if (typeof value === 'number') return value;
  return ({ low: 1, medium: 3, high: 4, critical: 5 } as Record<string, number>)[value] ?? 3;
}

type CapacityResult = Awaited<ReturnType<typeof computeCapacity>>;

async function buildPrioritization(
  ctx: PlanningContext,
  query: PrioritizationQuery,
  capacity: CapacityResult,
  areas: readonly StrategicAreaDto[],
): Promise<PrioritizationDto> {
  const today = query.asOf ?? todayFor(ctx);
  const weekStart = query.weekStart ?? weekStartFor(today);
  const rows = await loadPrioritizationRows(ctx, shiftLocalDate(weekStart, 6));
  const items: PrioritizationItem[] = rows.map((row) => ({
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
    availableMinutes:
      capacity.remainingMinutes > 0 ? capacity.remainingMinutes : capacity.availableMinutes,
    risk: row.risk ?? 0,
    contribution: row.contribution ?? 1,
  }));
  const priorities = prioritizeItems(items, DEFAULT_PLANNING_WEIGHTS);
  const tradeoffs = analyzeTradeoffs({
    items: priorities,
    capacity,
    areas: areas.map((area) => ({
      areaId: area.areaId,
      name: area.name,
    })),
  });
  return prioritizationDtoSchema.parse({
    items: priorities,
    tradeoffs,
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
}

export async function getPrioritization(
  ctx: PlanningContext,
  query: PrioritizationQuery,
): Promise<PrioritizationDto> {
  const today = query.asOf ?? todayFor(ctx);
  const weekStart = query.weekStart ?? weekStartFor(today);
  const [capacity, areas] = await Promise.all([
    computeCapacity(ctx, { weekStart }),
    listStrategicAreas(ctx),
  ]);
  return buildPrioritization(ctx, query, capacity, areas);
}
