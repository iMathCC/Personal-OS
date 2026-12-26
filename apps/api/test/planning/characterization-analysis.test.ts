import { beforeEach, describe, expect, it } from 'vitest';
import {
  computeCapacity,
  getCapacityProfile,
  getDashboard,
  getIntelligenceIntegration,
  getPrioritization,
  getVision,
  listCycles,
  listReviews,
  listScenarios,
  listStrategicAreas,
  listStrategicGoals,
} from '../../src/modules/planning/service';
import type { Client } from '../auth/helpers';
import { all, run } from '../db/helpers';
import {
  audits,
  CAREER_AREA,
  expectError,
  FIXED_NOW,
  FIXED_TODAY,
  FIXED_WEEK,
  fixedContext,
  get,
  GOAL_A,
  GOAL_B,
  insertProject,
  insertTask,
  LIFE_AREA,
  mutate,
  PROJECT,
  setupPlanning,
  success,
} from './characterization-helpers';

interface Identified {
  id: string;
  version: number;
}

describe('caracterização de Planning: capacidade, análise, revisões e painel', () => {
  let client: Client;
  let userId: string;

  beforeEach(async () => {
    ({ client, userId } = await setupPlanning());
  });

  const profileBody = {
    weeklyMinutes: 600,
    contingencyPercent: 10,
    allocations: [{ areaId: CAREER_AREA, percent: 100 }],
    preferences: ['Manhãs livres'],
    unavailability: [
      { from: '2026-12-08', to: '2026-12-08', minutesPerDay: 60, reason: 'Consulta' },
    ],
  };

  const saveProfile = (extra: Record<string, unknown> = {}, version?: number) =>
    mutate(
      client,
      'POST',
      '/capacity/profile',
      { ...profileBody, ...extra },
      version === undefined ? {} : { version },
    );

  const completedCycle = async () => {
    const cycle = await success<Identified>(
      await mutate(client, 'POST', '/cycles', {
        name: 'Ciclo concluído',
        startDate: '2026-10-05',
        endDate: '2026-11-29',
        goalIds: [GOAL_A],
      }),
      201,
    );
    for (const [version, status] of ['active', 'completed'].entries()) {
      await success(
        await mutate(
          client,
          'POST',
          `/cycles/${cycle.id}/transition`,
          { status },
          { version: version + 1 },
        ),
        200,
      );
    }
    return cycle;
  };

  describe('capacidade', () => {
    it('perfil: nulo, leitura igual à gravação, troca do ativo e auditoria', async () => {
      expect(await get(client, '/capacity/profile')).toBeNull();
      const one = await success<Identified>(await saveProfile(), 201);
      expect(one).toMatchObject({
        ...profileBody,
        unavailability: [{ ...profileBody.unavailability[0], id: `${one.id}-0` }],
        version: 1,
      });
      expect(await get(client, '/capacity/profile')).toEqual(one);
      const two = await success<Identified>(await saveProfile({ weeklyMinutes: 300 }, 1), 201);
      expect(two.version).toBe(2);
      expect(await get(client, '/capacity/profile')).toEqual(two);
      expect(await all('SELECT id, is_active FROM capacity_profiles ORDER BY is_active')).toEqual([
        { id: one.id, is_active: 0 },
        { id: two.id, is_active: 1 },
      ]);
      expect(await audits('capacity_profile', userId)).toEqual([
        {
          entityId: one.id,
          action: 'create',
          before: null,
          after: { weeklyMinutes: 600, version: 1 },
        },
        {
          entityId: two.id,
          action: 'create',
          before: null,
          after: { weeklyMinutes: 300, version: 2 },
        },
      ]);
    });

    it('perfil: fixa os textos de erro', async () => {
      await expectError(
        await saveProfile({}, 1),
        409,
        'CONFLICT',
        'Perfil de capacidade não existe para versão informada.',
      );
      await success(await saveProfile(), 201);
      await expectError(
        await saveProfile({}, 9),
        409,
        'CONFLICT',
        'Perfil de capacidade foi alterado por outra operação.',
      );
      await expectError(
        await saveProfile({ allocations: [{ areaId: 'inexistente', percent: 100 }] }, 1),
        404,
        'NOT_FOUND',
        'Área de alocação não encontrada.',
      );
    });

    it('com perfil ativo exige If-Match e recusa quem leu um perfil antigo', async () => {
      const stale = await success<Identified>(await saveProfile(), 201);
      await success(await saveProfile({ weeklyMinutes: 300 }, stale.version), 201);
      for (const version of [undefined, stale.version]) {
        await expectError(
          await saveProfile({ weeklyMinutes: 900 }, version),
          409,
          'CONFLICT',
          'Perfil de capacidade foi alterado por outra operação.',
        );
      }
      expect(await get(client, '/capacity/profile')).toMatchObject({
        weeklyMinutes: 300,
        version: 2,
      });
    });

    it('usa a semana local por padrão, a área Vida como reserva e ignora bloqueadas', async () => {
      await success(await saveProfile(), 201);
      await insertTask('t-meta', { goalId: GOAL_A, minutes: 120 });
      await insertTask('t-solta', { minutes: 30 });
      await insertTask('t-bloqueada', { goalId: GOAL_A, minutes: 500 });
      await run(
        "INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ('t-bloqueada', 't-meta')",
      );
      const capacity = await computeCapacity(fixedContext(userId), {});
      expect(capacity).toMatchObject({
        weekStart: FIXED_WEEK,
        weekEnd: '2026-12-13',
        configuredMinutes: 600,
        unavailableMinutes: 60,
        availableMinutes: 480,
        committedMinutes: 150,
        blockedTaskCount: 1,
      });
      expect(
        Object.fromEntries(capacity.byArea.map((area) => [area.areaId, area.committedMinutes])),
      ).toEqual({ [CAREER_AREA]: 120, [LIFE_AREA]: 30 });
    });
  });

  it('priorização: converte prioridade textual e preserva dados ausentes', async () => {
    await success(await mutate(client, 'POST', '/goals', { goalId: GOAL_B, importance: 5 }), 201);
    await insertProject('p-low', 'Baixa', 'low');
    await insertProject('p-medium', 'Média', 'medium');
    await insertProject('p-high', 'Alta', 'high');
    const { items, generatedAt } = await getPrioritization(fixedContext(userId), {});
    expect(generatedAt).toBe(FIXED_NOW);
    expect(Object.fromEntries(items.map((item) => [item.id, item.declaredPriority]))).toEqual({
      [GOAL_B]: 4,
      [PROJECT]: 5,
      'p-low': 1,
      'p-medium': 3,
      'p-high': 4,
    });
    expect(items.find((item) => item.id === PROJECT)).toMatchObject({
      kind: 'project',
      importance: 1,
      contribution: 1,
      progressPercent: null,
      minutes: null,
      today: FIXED_TODAY,
    });
    expect(items.find((item) => item.id === GOAL_B)).toMatchObject({
      kind: 'goal',
      importance: 5,
      progressPercent: null,
    });
  });

  it('cenários: leitura igual à criação, resultado congelado, limite, 404 e auditoria', async () => {
    await insertTask('t-meta', { goalId: GOAL_A, minutes: 120 });
    const create = (name: string) =>
      mutate(client, 'POST', '/scenarios', {
        name,
        weekStart: FIXED_WEEK,
        changes: [{ type: 'set_capacity', value: 600 }],
      });
    const scenario = await success<
      Identified & { algorithmVersion: string; result: { capacity: unknown } }
    >(await create('Cenário'), 201);
    expect(scenario.result.capacity).toMatchObject({
      configuredMinutes: 600,
      committedMinutes: 120,
    });
    await run("UPDATE tasks SET estimate_minutes = 5 WHERE id = 't-meta'");
    expect(await get(client, `/scenarios/${scenario.id}`)).toEqual(scenario);
    await success(await create('Outro'), 201);
    expect(await get(client, '/scenarios?limit=1')).toHaveLength(1);
    expect(await get(client, '/scenarios')).toHaveLength(2);
    await expectError(
      await client.request('/planning/scenarios/inexistente'),
      404,
      'NOT_FOUND',
      'Cenário não encontrado.',
    );
    expect((await audits('planning_scenario', userId))[0]).toEqual({
      entityId: scenario.id,
      action: 'create',
      before: null,
      after: {
        weekStart: FIXED_WEEK,
        algorithmVersion: scenario.algorithmVersion,
        version: 1,
      },
    });
  });

  it('revisões: ausente, criação, listagem, edição, auditoria e textos de erro', async () => {
    const save = (cycleId: string) =>
      mutate(client, 'POST', '/reviews', { cycleId, reflections: { learned: 'A' } });
    const edit = (cycleId: string, version?: number) =>
      mutate(
        client,
        'PATCH',
        `/reviews/${cycleId}`,
        { reflections: { keep: 'B' } },
        version === undefined ? {} : { version },
      );
    await expectError(await save('inexistente'), 404, 'NOT_FOUND', 'Ciclo não encontrado.');
    await expectError(await edit('inexistente', 1), 404, 'NOT_FOUND', 'Ciclo não encontrado.');
    const open = await success<Identified>(
      await mutate(client, 'POST', '/cycles', {
        name: 'Aberto',
        startDate: '2027-01-01',
        endDate: '2027-01-31',
      }),
      201,
    );
    await expectError(
      await save(open.id),
      409,
      'CONFLICT',
      'Só é possível revisar um ciclo concluído.',
    );

    const cycle = await completedCycle();
    expect(await get(client, `/reviews/${cycle.id}`)).toBeNull();
    await expectError(
      await edit(cycle.id, 1),
      404,
      'NOT_FOUND',
      'Revisão do ciclo não encontrada.',
    );
    const review = await success<Identified & { snapshot: unknown }>(await save(cycle.id), 201);
    expect(review).toMatchObject({
      cycleId: cycle.id,
      cycleName: 'Ciclo concluído',
      status: 'saved',
      reflections: { learned: 'A' },
      version: 1,
    });
    expect(await get(client, `/reviews/${cycle.id}`)).toEqual(review);
    await expectError(await save(cycle.id), 409, 'CONFLICT', 'Este ciclo já possui revisão salva.');
    for (const version of [undefined, 9]) {
      await expectError(
        await edit(cycle.id, version),
        409,
        'CONFLICT',
        'Revisão foi alterada por outra operação.',
      );
    }
    const updated = await success(await edit(cycle.id, 1), 200);
    expect(updated).toMatchObject({
      status: 'updated',
      version: 2,
      reflections: { keep: 'B' },
      snapshot: review.snapshot,
    });
    expect(await get(client, '/reviews')).toEqual([updated]);
    expect(await audits('planning_cycle_review', userId)).toEqual([
      {
        entityId: review.id,
        action: 'create',
        before: null,
        after: { cycleId: cycle.id, version: 1 },
      },
      { entityId: review.id, action: 'update', before: { version: 1 }, after: { version: 2 } },
    ]);
  });

  it('inteligência: devolve as dez semanas revisadas mais recentes', async () => {
    const weeks = Array.from({ length: 11 }, (_, index) =>
      new Date(Date.UTC(2026, 8, 7 + index * 7)).toISOString().slice(0, 10),
    );
    for (const week of weeks) {
      await run(
        `INSERT INTO weekly_reviews (id, week_start, week_end, timezone, snapshot_json)
         VALUES (?, ?, ?, 'America/Sao_Paulo', '{}')`,
        `wr-${week}`,
        week,
        week,
      );
    }
    const { weeklyReviewWeeks } = await getIntelligenceIntegration(fixedContext(userId));
    expect(weeklyReviewWeeks).toEqual(
      weeks
        .reverse()
        .slice(0, 10)
        .map((weekStart) => ({ weekStart })),
    );
  });

  it('painel preenchido: valores esperados e coerência com cada leitura individual', async () => {
    await success(
      await mutate(client, 'POST', '/vision', { statement: 'Visão', principles: ['P'] }),
      201,
    );
    await success(
      await mutate(client, 'POST', '/areas', { areaId: CAREER_AREA, importance: 5 }),
      201,
    );
    await success(await mutate(client, 'POST', '/goals', { goalId: GOAL_A, importance: 5 }), 201);
    await success(await saveProfile(), 201);
    await insertTask('t-meta', { goalId: GOAL_A, minutes: 120 });
    await insertTask('t-projeto', { projectId: PROJECT, status: 'blocked', minutes: 400 });
    await insertTask('t-feita', { goalId: GOAL_A, status: 'completed', minutes: 50 });
    const done = await completedCycle();
    await success(await mutate(client, 'POST', '/reviews', { cycleId: done.id }), 201);
    const current = await success<Identified>(
      await mutate(client, 'POST', '/cycles', {
        name: 'Atual',
        startDate: '2026-11-30',
        endDate: '2026-12-31',
        goalIds: [GOAL_A, GOAL_B],
        priorityGoalIds: [GOAL_B],
      }),
      201,
    );
    await success(
      await mutate(
        client,
        'POST',
        `/cycles/${current.id}/transition`,
        { status: 'active' },
        { version: 1 },
      ),
      200,
    );
    await success(
      await mutate(client, 'POST', '/scenarios', {
        name: 'Cenário',
        weekStart: FIXED_WEEK,
        changes: [{ type: 'set_capacity', value: 900 }],
      }),
      201,
    );

    const ctx = fixedContext(userId);
    const dashboard = await getDashboard(ctx);

    expect(dashboard).toMatchObject({
      date: FIXED_TODAY,
      timezone: 'America/Sao_Paulo',
      generatedAt: FIXED_NOW,
      truncated: false,
      vision: { statement: 'Visão', principles: ['P'] },
      areas: [{ areaId: CAREER_AREA, goalCount: 1 }],
      strategicGoals: [{ goalId: GOAL_A, title: 'Meta A' }],
      currentCycle: {
        id: current.id,
        status: 'active',
        hasReview: false,
        objectives: [
          { goalId: GOAL_B, isPriority: true },
          { goalId: GOAL_A, isPriority: false },
        ],
      },
      capacity: { weekStart: FIXED_WEEK, availableMinutes: 480, skippedCompletedCount: 1 },
      scenarios: [{ name: 'Cenário' }],
      reviews: [{ cycleId: done.id, cycleName: 'Ciclo concluído' }],
    });
    expect(dashboard.availableAreas).toHaveLength(8);
    expect(dashboard.availableGoals.map((goal) => goal.id)).toEqual([GOAL_A, GOAL_B]);
    expect(dashboard.cycles.find((cycle) => cycle.id === done.id)?.hasReview).toBe(true);
    expect(dashboard.prioritization?.items.map((item) => item.id).sort()).toEqual([
      GOAL_A,
      PROJECT,
    ]);

    // O painel usa um SQL próprio; precisa coincidir com as leituras individuais.
    expect(dashboard.vision).toEqual(await getVision(ctx));
    expect(dashboard.areas).toEqual(await listStrategicAreas(ctx));
    expect(dashboard.strategicGoals).toEqual(await listStrategicGoals(ctx));
    expect(dashboard.cycles).toEqual(await listCycles(ctx));
    expect(dashboard.capacity).toEqual(await computeCapacity(ctx, {}));
    expect(dashboard.prioritization).toEqual(await getPrioritization(ctx, {}));
    expect(dashboard.scenarios).toEqual(await listScenarios(ctx, 20));
    expect(dashboard.reviews).toEqual(await listReviews(ctx));
    expect(await getCapacityProfile(ctx)).toMatchObject({ weeklyMinutes: 600 });
    const { alerts, recommendations, sourcesWithData, coverage, truncated } =
      await getIntelligenceIntegration(ctx);
    expect(dashboard.intelligence).toEqual({
      alerts,
      recommendations,
      sourcesWithData,
      coverage,
      truncated,
    });
  });
});
