import { beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '../auth/helpers';
import { all } from '../db/helpers';
import {
  audits,
  expectError,
  get,
  GOAL_A,
  GOAL_B,
  mutate,
  PROJECT,
  setupPlanning,
  success,
} from './characterization-helpers';

interface Cycle {
  id: string;
  version: number;
  status: string;
}

describe('caracterização de Planning: ciclos', () => {
  let client: Client;
  let userId: string;

  beforeEach(async () => {
    ({ client, userId } = await setupPlanning());
  });

  const createCycle = async (extra: Record<string, unknown> = {}) =>
    success<Cycle>(
      await mutate(client, 'POST', '/cycles', {
        name: 'Ciclo 1',
        startDate: '2027-01-01',
        endDate: '2027-03-31',
        ...extra,
      }),
      201,
    );

  const transition = (id: string, status: string, version?: number) =>
    mutate(
      client,
      'POST',
      `/cycles/${id}/transition`,
      { status },
      version === undefined ? {} : { version },
    );

  const objectives = (cycleId: string) =>
    all(
      'SELECT goal_id, is_priority FROM planning_cycle_objectives WHERE cycle_id = ? ORDER BY goal_id',
      cycleId,
    );

  it('cria com metas prioritárias primeiro e lê por id quando não há metas', async () => {
    const created = await createCycle({
      goalIds: [GOAL_A, GOAL_B],
      priorityGoalIds: [GOAL_B],
      priorityProjects: [PROJECT],
    });
    expect(created).toMatchObject({
      status: 'planned',
      version: 1,
      theme: null,
      priorityProjects: [PROJECT],
      hasReview: false,
      objectives: [
        { goalId: GOAL_B, title: 'Meta B', isPriority: true },
        { goalId: GOAL_A, title: 'Meta A', isPriority: false },
      ],
    });
    const empty = await createCycle({ startDate: '2027-05-01', endDate: '2027-05-31' });
    expect(await get(client, `/cycles/${empty.id}`)).toEqual(empty);
    await expectError(
      await client.request('/planning/cycles/inexistente'),
      404,
      'NOT_FOUND',
      'Ciclo não encontrado.',
    );
  });

  it('GET por id devolve as metas com a prioridade como booleano', async () => {
    const cycle = await createCycle({ goalIds: [GOAL_A, GOAL_B], priorityGoalIds: [GOAL_B] });
    expect(await get(client, `/cycles/${cycle.id}`)).toEqual(cycle);
  });

  it('filtra por status e respeita limit; cursor não faz parte do contrato', async () => {
    const older = await createCycle();
    const newer = await createCycle({ startDate: '2027-05-01', endDate: '2027-05-31' });
    await success(await transition(older.id, 'active', 1), 200);
    const ids = async (query: string) =>
      (await get<Cycle[]>(client, `/cycles${query}`)).map((item) => item.id);
    expect(await ids('?status=active')).toEqual([older.id]);
    expect(await ids('?status=planned')).toEqual([newer.id]);
    expect(await ids('')).toEqual([newer.id, older.id]);
    expect(await ids('?limit=1')).toEqual([newer.id]);
    expect((await client.request('/planning/cycles?cursor=x')).status).toBe(400);
  });

  it('fixa os erros de criação', async () => {
    await createCycle();
    const attempt = (json: Record<string, unknown>) =>
      mutate(client, 'POST', '/cycles', {
        name: 'Ciclo 2',
        startDate: '2027-05-01',
        endDate: '2027-05-31',
        ...json,
      });
    await expectError(
      await attempt({ startDate: '2027-03-31' }),
      409,
      'CONFLICT',
      'O período sobrepõe o ciclo ativo "Ciclo 1".',
    );
    await expectError(
      await attempt({ goalIds: ['inexistente'] }),
      404,
      'NOT_FOUND',
      'Um dos objetivos selecionados não existe.',
    );
    await expectError(
      await attempt({ priorityProjects: ['inexistente'] }),
      404,
      'NOT_FOUND',
      'Um dos projetos prioritários não existe.',
    );
    await expectError(
      await attempt({ priorityGoalIds: [GOAL_A] }),
      400,
      'VALIDATION_ERROR',
      'Metas prioritárias devem estar entre os objetivos do ciclo.',
    );
    await expectError(
      await attempt({ endDate: '2028-12-31' }),
      422,
      'BUSINESS_RULE_VIOLATION',
      'Um ciclo de planejamento não pode exceder 366 dias.',
    );
  });

  it('PATCH altera todos os campos, regrava metas, audita e é idempotente', async () => {
    const cycle = await createCycle({ goalIds: [GOAL_A], priorityGoalIds: [GOAL_A] });
    const body = {
      name: 'Ciclo revisto',
      startDate: '2027-02-01',
      endDate: '2027-04-30',
      theme: 'Tema',
      expectedResults: ['R'],
      successCriteria: ['C'],
      priorityProjects: [PROJECT],
      goalIds: [GOAL_A, GOAL_B],
      priorityGoalIds: [GOAL_B],
    };
    const patch = () =>
      mutate(client, 'PATCH', `/cycles/${cycle.id}`, body, { version: 1, key: 'cycle-patch' });
    const updated = await success(await patch(), 200);
    expect(updated).toEqual({
      id: cycle.id,
      name: 'Ciclo revisto',
      startDate: '2027-02-01',
      endDate: '2027-04-30',
      version: 2,
      status: 'planned',
    });
    const replay = await patch();
    expect(replay.headers.get('Idempotent-Replayed')).toBe('true');
    expect(await success(replay, 200)).toEqual(updated);

    expect((await get<unknown[]>(client, '/cycles'))[0]).toMatchObject({
      theme: 'Tema',
      expectedResults: ['R'],
      successCriteria: ['C'],
      priorityProjects: [PROJECT],
      objectives: [
        { goalId: GOAL_B, isPriority: true },
        { goalId: GOAL_A, isPriority: false },
      ],
      version: 2,
    });
    expect(await audits('planning_cycle', userId)).toEqual([
      {
        entityId: cycle.id,
        action: 'create',
        before: null,
        after: {
          status: 'planned',
          version: 1,
          startDate: '2027-01-01',
          endDate: '2027-03-31',
        },
      },
      {
        entityId: cycle.id,
        action: 'update',
        before: { status: 'planned', version: 1 },
        after: {
          status: 'planned',
          version: 2,
          startDate: '2027-02-01',
          endDate: '2027-04-30',
        },
      },
    ]);
  });

  it('PATCH sem goalIds preserva metas e campos; lista vazia remove as metas', async () => {
    const cycle = await createCycle({
      theme: 'Tema',
      goalIds: [GOAL_A],
      priorityGoalIds: [GOAL_A],
    });
    const path = `/cycles/${cycle.id}`;
    await success(await mutate(client, 'PATCH', path, { name: 'Novo nome' }, { version: 1 }), 200);
    expect(await objectives(cycle.id)).toEqual([{ goal_id: GOAL_A, is_priority: 1 }]);
    expect((await get<unknown[]>(client, '/cycles'))[0]).toMatchObject({
      name: 'Novo nome',
      theme: 'Tema',
      startDate: '2027-01-01',
    });
    await success(
      await mutate(client, 'PATCH', path, { theme: null, goalIds: [] }, { version: 2 }),
      200,
    );
    expect(await objectives(cycle.id)).toEqual([]);
    expect((await get<unknown[]>(client, '/cycles'))[0]).toMatchObject({ theme: null, version: 3 });
  });

  it('PATCH fixa os textos de erro', async () => {
    await createCycle();
    const cycle = await createCycle({
      name: 'Ciclo 2',
      startDate: '2027-05-01',
      endDate: '2027-05-31',
    });
    const patch = (json: unknown, version?: number, id = cycle.id) =>
      mutate(client, 'PATCH', `/cycles/${id}`, json, version === undefined ? {} : { version });
    await expectError(
      await patch({ name: 'X' }, 1, 'inexistente'),
      404,
      'NOT_FOUND',
      'Ciclo não encontrado.',
    );
    for (const version of [undefined, 9]) {
      await expectError(
        await patch({ name: 'X' }, version),
        409,
        'CONFLICT',
        'Ciclo foi alterado por outra operação.',
      );
    }
    await expectError(
      await patch({ endDate: '2027-04-01' }, 1),
      400,
      'VALIDATION_ERROR',
      'A data final não pode anteceder a inicial.',
    );
    await expectError(
      await patch({ startDate: '2027-03-31' }, 1),
      409,
      'CONFLICT',
      'O período sobrepõe o ciclo ativo "Ciclo 1".',
    );
    await expectError(
      await patch({ goalIds: ['inexistente'] }, 1),
      404,
      'NOT_FOUND',
      'Um dos objetivos selecionados não existe.',
    );
    await expectError(
      await patch({ priorityProjects: ['inexistente'] }, 1),
      404,
      'NOT_FOUND',
      'Um dos projetos prioritários não existe.',
    );
  });

  it('PATCH só com priorityGoalIds muda as prioridades e mantém as metas do ciclo', async () => {
    const cycle = await createCycle({ goalIds: [GOAL_A, GOAL_B], priorityGoalIds: [GOAL_A] });
    const patch = (priorityGoalIds: string[], version: number) =>
      mutate(client, 'PATCH', `/cycles/${cycle.id}`, { priorityGoalIds }, { version });
    await success(await patch([GOAL_B], 1), 200);
    expect(await objectives(cycle.id)).toEqual([
      { goal_id: GOAL_A, is_priority: 0 },
      { goal_id: GOAL_B, is_priority: 1 },
    ]);
    await success(await patch([], 2), 200);
    expect(await objectives(cycle.id)).toEqual([
      { goal_id: GOAL_A, is_priority: 0 },
      { goal_id: GOAL_B, is_priority: 0 },
    ]);
  });

  it('PATCH só com priorityGoalIds recusa meta que não está no ciclo', async () => {
    const cycle = await createCycle({ goalIds: [GOAL_A] });
    await expectError(
      await mutate(
        client,
        'PATCH',
        `/cycles/${cycle.id}`,
        { priorityGoalIds: [GOAL_B] },
        { version: 1 },
      ),
      400,
      'VALIDATION_ERROR',
      'Metas prioritárias devem estar entre os objetivos do ciclo.',
    );
    expect(await objectives(cycle.id)).toEqual([{ goal_id: GOAL_A, is_priority: 0 }]);
  });

  it('transições: resposta, auditoria e erros; ciclo encerrado não é editável', async () => {
    const cycle = await createCycle();
    await expectError(
      await transition('inexistente', 'active', 1),
      404,
      'NOT_FOUND',
      'Ciclo não encontrado.',
    );
    await expectError(
      await transition(cycle.id, 'active', 9),
      409,
      'CONFLICT',
      'Ciclo foi alterado por outra operação.',
    );
    await expectError(
      await transition(cycle.id, 'completed', 1),
      422,
      'BUSINESS_RULE_VIOLATION',
      'Transição de ciclo inválida: planned → completed.',
    );
    expect(await success(await transition(cycle.id, 'cancelled', 1), 200)).toEqual({
      id: cycle.id,
      status: 'cancelled',
      version: 2,
    });
    // O encerramento é verificado antes da versão: versão errada dá o mesmo texto.
    await expectError(
      await mutate(client, 'PATCH', `/cycles/${cycle.id}`, { name: 'X' }, { version: 9 }),
      409,
      'CONFLICT',
      'Ciclo encerrado não pode ser editado.',
    );
    expect((await audits('planning_cycle', userId)).at(-1)).toEqual({
      entityId: cycle.id,
      action: 'update',
      before: { status: 'planned' },
      after: { status: 'cancelled' },
    });
    // Cancelado não bloqueia novo ciclo no mesmo período.
    await createCycle({ name: 'Substituto' });
  });
});
