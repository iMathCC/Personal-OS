import seedSql from '../../../../packages/db/src/seed.sql?raw';
import { beforeEach, describe, expect, it } from 'vitest';
import { bodyOf, newClient, performSetup, type Client } from '../auth/helpers';
import { all, applyCurrentSchema, executeSql, first, resetDatabase, run } from '../db/helpers';

interface Envelope<T> {
  data: T;
  meta: { requestId: string };
  error?: { code: string; message: string };
}

const AREA_ID = '01a1fb52-074d-7043-a390-7ce33d475268';
const GOAL_ID = '0194a4d0-0000-7000-8000-000000000081';
const TASK_ID = '0194a4d0-0000-7000-8000-000000000082';
const WEEK = '2026-11-23';

async function dataOf<T>(response: Response): Promise<T> {
  expect(response.status).toBeLessThan(300);
  return (await bodyOf<Envelope<T>>(response)).data;
}

describe('API de Estratégia e Planejamento — Entrega 16', () => {
  let client: Client;

  beforeEach(async () => {
    await resetDatabase();
    await applyCurrentSchema();
    await executeSql(seedSql);
    client = (await performSetup()).client;
    await run(
      `INSERT INTO goals (id, area_id, title, horizon, status, priority, manual_progress, target_date, source_id)
       VALUES (?, ?, ?, 'medium', 'active', 3, 20, '2026-12-15', 'src_manual')`,
      GOAL_ID,
      AREA_ID,
      'Meta real de carreira',
    );
    await run(
      `INSERT INTO tasks (id, title, goal_id, status, estimate_minutes, source_id)
       VALUES (?, ?, ?, 'todo', 120, 'src_manual')`,
      TASK_ID,
      'Tarefa estimada',
      GOAL_ID,
    );
  });

  it('exige sessão, CSRF e parâmetros estritamente válidos', async () => {
    const anonymous = await newClient();
    for (const path of [
      '/planning/dashboard',
      '/planning/vision',
      '/planning/cycles',
      '/planning/capacity',
      '/planning/prioritization',
      '/planning/scenarios',
      '/planning/reviews',
    ]) {
      expect((await anonymous.request(path)).status).toBe(401);
    }

    expect((await client.request('/planning/dashboard?extra=1')).status).toBe(400);
    expect((await client.request('/planning/capacity?weekStart=2026-02-30')).status).toBe(400);
    expect((await client.request('/planning/prioritization?limit=201')).status).toBe(400);
    expect((await client.request('/planning/cycles?status=unknown')).status).toBe(400);
    expect(
      (
        await client.request('/planning/vision', {
          method: 'POST',
          json: { statement: 'Visão', extra: 1 },
          headers: { 'Idempotency-Key': 'invalid-1' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await client.request('/planning/vision', {
          method: 'POST',
          json: { statement: 'Visão' },
          skipCsrf: true,
          headers: { 'Idempotency-Key': 'no-csrf' },
        })
      ).status,
    ).toBe(403);
  });

  it('versiona a visão, preserva versões antigas e aplica idempotência/If-Match com auditoria', async () => {
    const createBody = {
      statement: 'Minha visão de vida',
      horizonYears: 10,
      principles: ['Autonomia'],
      desiredOutcomes: ['Trabalho sustentável'],
    };
    const created = await client.request('/planning/vision', {
      method: 'POST',
      json: createBody,
      headers: { 'Idempotency-Key': 'vision-create-1' },
    });
    expect(created.status).toBe(201);
    const vision = await dataOf<{ id: string; version: number; statement: string }>(created);
    expect(vision).toMatchObject({ version: 1, statement: 'Minha visão de vida' });

    const replay = await client.request('/planning/vision', {
      method: 'POST',
      json: createBody,
      headers: { 'Idempotency-Key': 'vision-create-1' },
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('Idempotent-Replayed')).toBe('true');
    expect((await dataOf<{ id: string }>(replay)).id).toBe(vision.id);

    const updated = await client.request(`/planning/vision/${vision.id}`, {
      method: 'PATCH',
      json: { statement: 'Visão revisada', changeNote: 'Revisão anual' },
      headers: { 'Idempotency-Key': 'vision-update-1', 'If-Match': '1' },
    });
    expect(updated.status).toBe(201);
    const next = await dataOf<{ id: string; version: number; statement: string }>(updated);
    expect(next).toMatchObject({ version: 2, statement: 'Visão revisada' });
    expect(next.id).not.toBe(vision.id);

    expect(
      (
        await client.request(`/planning/vision/${vision.id}`, {
          method: 'PATCH',
          json: { statement: 'Conflito' },
          headers: { 'Idempotency-Key': 'vision-conflict', 'If-Match': '1' },
        })
      ).status,
    ).toBe(409);

    const history = await dataOf<{ items: { version: number; status: string }[] }>(
      await client.request('/planning/vision/history?limit=50'),
    );
    expect(history.items).toHaveLength(2);
    expect(history.items.map((item) => item.status)).toEqual(['active', 'superseded']);
    const active = await dataOf<{ statement: string }>(await client.request('/planning/vision'));
    expect(active.statement).toBe('Visão revisada');

    const audits = await all<{ action: string; entity_type: string }>(
      "SELECT action, entity_type FROM audit_log WHERE entity_type = 'life_vision' ORDER BY action",
    );
    expect(audits).toEqual([
      { action: 'create', entity_type: 'life_vision' },
      { action: 'create', entity_type: 'life_vision' },
      { action: 'update', entity_type: 'life_vision' },
    ]);
  });

  it('vincula áreas e metas reais e rejeita referências inexistentes', async () => {
    expect(
      (
        await client.request('/planning/areas', {
          method: 'POST',
          json: { areaId: 'area-inexistente', importance: 3 },
          headers: { 'Idempotency-Key': 'area-bad' },
        })
      ).status,
    ).toBe(404);

    const area = await dataOf<{ areaId: string; importance: number; version: number }>(
      await client.request('/planning/areas', {
        method: 'POST',
        json: { areaId: AREA_ID, importance: 4 },
        headers: { 'Idempotency-Key': 'area-create' },
      }),
    );
    expect(area).toMatchObject({ areaId: AREA_ID, importance: 4, version: 1 });

    const strategic = await dataOf<{ goalId: string; title: string; importance: number }>(
      await client.request('/planning/goals', {
        method: 'POST',
        json: { goalId: GOAL_ID, importance: 5, horizon: 'long' },
        headers: { 'Idempotency-Key': 'goal-create' },
      }),
    );
    expect(strategic).toMatchObject({
      goalId: GOAL_ID,
      title: 'Meta real de carreira',
      importance: 5,
    });

    expect(
      (
        await client.request('/planning/goals', {
          method: 'POST',
          json: { goalId: 'goal-inexistente' },
          headers: { 'Idempotency-Key': 'goal-bad' },
        })
      ).status,
    ).toBe(404);
  });

  it('valida ciclos, transições, sobreposição e revisão com snapshot congelado', async () => {
    const createCycle = (startDate: string, endDate: string, key: string) =>
      client.request('/planning/cycles', {
        method: 'POST',
        json: {
          name: 'Ciclo 4T/2026',
          startDate,
          endDate,
          theme: 'Foco sustentável',
          goalIds: [GOAL_ID],
          priorityGoalIds: [GOAL_ID],
          expectedResults: ['Meta concluída'],
          successCriteria: ['Progresso em 100%'],
        },
        headers: { 'Idempotency-Key': key },
      });

    expect((await createCycle('2026-12-20', '2026-11-23', 'cycle-invalid')).status).toBe(400);
    const created = await createCycle(WEEK, '2026-12-20', 'cycle-create');
    expect(created.status).toBe(201);
    const cycle = await dataOf<{ id: string; version: number; objectives: unknown[] }>(created);
    expect(cycle.objectives).toHaveLength(1);

    expect((await createCycle('2026-12-01', '2026-12-15', 'cycle-overlap')).status).toBe(409);
    expect(
      (
        await client.request('/planning/cycles', {
          method: 'POST',
          json: {
            name: 'Ciclo inválido',
            startDate: '2027-01-01',
            endDate: '2027-01-20',
            priorityGoalIds: [GOAL_ID],
          },
          headers: { 'Idempotency-Key': 'cycle-subset' },
        })
      ).status,
    ).toBe(400);

    const active = await client.request(`/planning/cycles/${cycle.id}/transition`, {
      method: 'POST',
      json: { status: 'active' },
      headers: { 'Idempotency-Key': 'cycle-active', 'If-Match': String(cycle.version) },
    });
    expect(active.status).toBe(200);
    const activeDto = await dataOf<{ version: number }>(active);

    expect(
      (
        await client.request('/planning/reviews', {
          method: 'POST',
          json: { cycleId: cycle.id },
          headers: { 'Idempotency-Key': 'review-early' },
        })
      ).status,
    ).toBe(409);

    const completed = await client.request(`/planning/cycles/${cycle.id}/transition`, {
      method: 'POST',
      json: { status: 'completed' },
      headers: { 'Idempotency-Key': 'cycle-complete', 'If-Match': String(activeDto.version) },
    });
    expect(completed.status).toBe(200);

    const review = await dataOf<{
      id: string;
      version: number;
      snapshot: { cycle: { name: string }; reflections: Record<string, string> };
    }>(
      await client.request('/planning/reviews', {
        method: 'POST',
        json: { cycleId: cycle.id, reflections: { learned: 'Reflexão opcional' } },
        headers: { 'Idempotency-Key': 'review-create' },
      }),
    );
    expect(review.snapshot.cycle.name).toBe('Ciclo 4T/2026');
    expect(review.snapshot.reflections).toEqual({ learned: 'Reflexão opcional' });

    const listed = await dataOf<{ id: string; objectives: unknown[]; hasReview: boolean }[]>(
      await client.request('/planning/cycles'),
    );
    const listedCycle = listed.find((item) => item.id === cycle.id);
    expect(listedCycle).toMatchObject({ objectives: [{ goalId: GOAL_ID }], hasReview: true });

    const updated = await client.request(`/planning/reviews/${cycle.id}`, {
      method: 'PATCH',
      json: { reflections: { learned: 'Nova reflexão' } },
      headers: { 'Idempotency-Key': 'review-update', 'If-Match': String(review.version) },
    });
    expect(updated.status).toBe(200);
    const saved = await dataOf<{ snapshot: unknown; version: number }>(
      await client.request(`/planning/reviews/${cycle.id}`),
    );
    expect(saved.version).toBe(2);
    expect(JSON.stringify(saved.snapshot)).toContain('Reflexão opcional');
    expect(JSON.stringify(saved.snapshot)).not.toContain('Nova reflexão');
  });

  it('separa capacidade configurada de estimativas e preserva preferências', async () => {
    const profile = await dataOf<{ version: number; preferences: string[] }>(
      await client.request('/planning/capacity/profile', {
        method: 'POST',
        json: {
          weeklyMinutes: 600,
          contingencyPercent: 10,
          allocations: [{ areaId: AREA_ID, percent: 100 }],
          preferences: ['Manhãs livres'],
          unavailability: [{ from: WEEK, to: WEEK, minutesPerDay: 60, reason: 'Feriado' }],
        },
        headers: { 'Idempotency-Key': 'capacity-create' },
      }),
    );
    expect(profile.preferences).toEqual(['Manhãs livres']);

    const capacity = await dataOf<{
      weekStart: string;
      configuredMinutes: number;
      unavailableMinutes: number;
      availableMinutes: number;
      committedMinutes: number;
      coverage: number;
      skippedCompletedCount: number;
      warnings: string[];
      byArea: { areaId: string; committedMinutes: number }[];
    }>(await client.request(`/planning/capacity?weekStart=${WEEK}`));
    expect(capacity).toMatchObject({
      weekStart: WEEK,
      configuredMinutes: 600,
      unavailableMinutes: 60,
      availableMinutes: 480,
      committedMinutes: 120,
      coverage: 1,
    });
    const areaCapacity = capacity.byArea[0];
    if (areaCapacity === undefined)
      throw new Error('A capacidade deveria incluir a área configurada.');
    expect(areaCapacity.areaId).toBe(AREA_ID);
    expect(capacity.warnings.join(' ')).not.toMatch(/não configurada/i);

    expect(
      (
        await client.request('/planning/capacity/profile', {
          method: 'POST',
          json: {
            weeklyMinutes: 500,
            contingencyPercent: 10,
            allocations: [],
            unavailability: [],
          },
          headers: { 'Idempotency-Key': 'capacity-conflict', 'If-Match': '99' },
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await client.request('/planning/capacity/profile', {
          method: 'POST',
          json: {
            weeklyMinutes: 500,
            contingencyPercent: 10,
            allocations: [{ areaId: 'area-inexistente', percent: 100 }],
            unavailability: [],
          },
          headers: { 'Idempotency-Key': 'capacity-bad-area', 'If-Match': '1' },
        })
      ).status,
    ).toBe(404);
  });

  it('prioriza, mostra trade-offs e simula cenários sem alterar dados reais', async () => {
    await client.request('/planning/goals', {
      method: 'POST',
      json: { goalId: GOAL_ID, importance: 5 },
      headers: { 'Idempotency-Key': 'goal-for-priority' },
    });
    await client.request('/planning/capacity/profile', {
      method: 'POST',
      json: {
        weeklyMinutes: 100,
        contingencyPercent: 10,
        allocations: [{ areaId: AREA_ID, percent: 100 }],
        unavailability: [],
      },
      headers: { 'Idempotency-Key': 'capacity-for-priority' },
    });

    const prioritization = await dataOf<{
      items: {
        id: string;
        declaredPriority: number;
        suggestedPriority: number;
        reasons: unknown[];
      }[];
      tradeoffs: { code: string }[];
      formula: string;
      limitations: string[];
    }>(await client.request(`/planning/prioritization?weekStart=${WEEK}&asOf=2026-11-22`));
    expect(prioritization.items).toHaveLength(1);
    const ranked = prioritization.items[0];
    if (ranked === undefined) throw new Error('A priorização deveria retornar a meta real.');
    expect(ranked.declaredPriority).toBe(3);
    expect(ranked.reasons.length).toBeGreaterThan(0);
    expect(prioritization.formula.length).toBeGreaterThan(0);
    expect(prioritization.limitations.length).toBeGreaterThan(0);
    expect(prioritization.tradeoffs.map((item) => item.code)).toContain('CAPACITY_OVERLOAD');

    const before = await first<{ estimate_minutes: number }>(
      'SELECT estimate_minutes FROM tasks WHERE id = ?',
      TASK_ID,
    );
    const comparison = await dataOf<{
      base: { capacity: { committedMinutes: number } };
      scenario: { capacity: { committedMinutes: number }; ignored: string[] };
      deltas: { committedMinutes: number };
    }>(
      await client.request('/planning/scenarios/compare', {
        method: 'POST',
        json: {
          weekStart: WEEK,
          changes: [
            { type: 'set_capacity', value: 600 },
            { type: 'exclude_task', taskId: TASK_ID },
          ],
        },
      }),
    );
    expect(comparison.base.capacity.committedMinutes).toBe(120);
    expect(comparison.scenario.capacity.committedMinutes).toBe(0);
    expect(comparison.deltas.committedMinutes).toBe(-120);
    expect(
      await first<{ estimate_minutes: number }>(
        'SELECT estimate_minutes FROM tasks WHERE id = ?',
        TASK_ID,
      ),
    ).toEqual(before);

    const ignored = await dataOf<{ ignored: string[] }>(
      await client.request('/planning/scenarios/simulate', {
        method: 'POST',
        json: {
          weekStart: WEEK,
          changes: [{ type: 'set_goal_importance', goalId: 'inexistente', value: 5 }],
        },
      }),
    );
    expect(ignored.ignored).toContain('set_goal_importance sem alvo ou valor.');

    const scenario = await dataOf<{ id: string; weekStart: string; changes: unknown[] }>(
      await client.request('/planning/scenarios', {
        method: 'POST',
        json: {
          name: 'Cenário sem tarefa',
          hypotheses: 'Se a tarefa for removida',
          weekStart: WEEK,
          changes: [{ type: 'exclude_task', taskId: TASK_ID }],
        },
        headers: { 'Idempotency-Key': 'scenario-create' },
      }),
    );
    expect(scenario.weekStart).toBe(WEEK);
    expect(scenario.changes).toHaveLength(1);
    expect((await dataOf<unknown[]>(await client.request('/planning/scenarios'))).length).toBe(1);
  });

  it('publica painel integrado com fontes reais e sinais da Inteligência', async () => {
    const dashboard = await dataOf<{
      vision: null;
      availableAreas: unknown[];
      availableGoals: { id: string }[];
      intelligence: { alerts: number; recommendations: number; coverage: string[] };
      truncated: boolean;
    }>(await client.request('/planning/dashboard'));
    expect(dashboard.vision).toBeNull();
    expect(dashboard.availableAreas.length).toBeGreaterThan(0);
    expect(dashboard.availableGoals.map((goal) => goal.id)).toContain(GOAL_ID);
    expect(dashboard.intelligence).not.toBeNull();
    expect(dashboard.intelligence.coverage).toEqual(expect.arrayContaining(['goals', 'tasks']));
    expect(dashboard.truncated).toBe(false);

    const integration = await dataOf<{
      algorithms: Record<string, string>;
      weeklyReviewWeeks: unknown[];
    }>(await client.request('/planning/intelligence'));
    expect(Object.keys(integration.algorithms).length).toBeGreaterThan(0);
    expect(integration.weeklyReviewWeeks).toEqual([]);
  });
});
