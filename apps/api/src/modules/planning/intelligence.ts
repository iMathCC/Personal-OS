import { sql } from 'drizzle-orm';
import type { PlanningContext } from './context';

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

export async function reviewIntelligence(ctx: PlanningContext) {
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
