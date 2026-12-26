import { beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '../auth/helpers';
import { all, first } from '../db/helpers';
import {
  audits,
  CAREER_AREA,
  expectError,
  get,
  GOAL_A,
  GOAL_B,
  mutate,
  setupPlanning,
  success,
} from './characterization-helpers';

interface Vision {
  id: string;
  version: number;
  status: string;
}

describe('caracterização de Planning: visão, áreas e metas', () => {
  let client: Client;
  let userId: string;

  beforeEach(async () => {
    ({ client, userId } = await setupPlanning());
  });

  const strategicGoalId = async (goalId: string) =>
    (await first<{ id: string }>('SELECT id FROM strategic_goals WHERE goal_id = ?', goalId)).id;

  describe('visão', () => {
    it('devolve null sem visão e recusa segunda visão ativa, mas aceita rascunho', async () => {
      expect(await get(client, '/vision')).toBeNull();
      await success(await mutate(client, 'POST', '/vision', { statement: 'Ativa' }), 201);
      await expectError(
        await mutate(client, 'POST', '/vision', { statement: 'Outra' }),
        409,
        'CONFLICT',
        'Já existe visão ativa; atualize a visão para criar nova versão.',
      );
      const draft = await success<Vision>(
        await mutate(client, 'POST', '/vision', { statement: 'Rascunho', status: 'draft' }),
        201,
      );
      expect(draft).toMatchObject({ version: 1, status: 'draft' });
    });

    it('fixa os erros de PATCH: inexistente, versão, substituída e outra ativa', async () => {
      const patch = (id: string, json: unknown, version?: number) =>
        mutate(client, 'PATCH', `/vision/${id}`, json, version === undefined ? {} : { version });
      await expectError(
        await patch('inexistente', { statement: 'X' }, 1),
        404,
        'NOT_FOUND',
        'Visão não encontrada.',
      );
      const active = await success<Vision>(
        await mutate(client, 'POST', '/vision', { statement: 'Ativa' }),
        201,
      );
      for (const version of [undefined, 9]) {
        await expectError(
          await patch(active.id, { statement: 'X' }, version),
          409,
          'CONFLICT',
          'Visão foi alterada por outra operação.',
        );
      }
      const draft = await success<Vision>(
        await mutate(client, 'POST', '/vision', { statement: 'Rascunho', status: 'draft' }),
        201,
      );
      await expectError(
        await patch(draft.id, { status: 'active' }, 1),
        409,
        'CONFLICT',
        'Já existe outra visão ativa.',
      );
      await success(await patch(active.id, { statement: 'Nova' }, 1), 201);
      await expectError(
        await patch(active.id, { statement: 'X' }, 1),
        409,
        'CONFLICT',
        'Versão da visão já foi substituída.',
      );
    });

    it('preserva campos omitidos, encadeia versões, audita e sinaliza truncamento', async () => {
      const v1 = await success<Vision>(
        await mutate(client, 'POST', '/vision', {
          statement: 'Original',
          horizonYears: 10,
          principles: ['Autonomia'],
          desiredOutcomes: ['Equilíbrio'],
        }),
        201,
      );
      const v2 = await success<Vision>(
        await mutate(
          client,
          'PATCH',
          `/vision/${v1.id}`,
          { horizonYears: null, changeNote: 'Sem prazo' },
          { version: 1 },
        ),
        201,
      );
      expect(v2).toMatchObject({
        version: 2,
        status: 'active',
        statement: 'Original',
        horizonYears: null,
        principles: ['Autonomia'],
        desiredOutcomes: ['Equilíbrio'],
      });
      expect(
        await all(
          'SELECT id, status, superseded_by, change_note FROM life_vision_versions ORDER BY version',
        ),
      ).toEqual([
        { id: v1.id, status: 'superseded', superseded_by: v2.id, change_note: null },
        { id: v2.id, status: 'active', superseded_by: null, change_note: 'Sem prazo' },
      ]);
      expect(await audits('life_vision', userId)).toEqual([
        {
          entityId: v1.id,
          action: 'create',
          before: null,
          after: { version: 1, status: 'active' },
        },
        {
          entityId: v1.id,
          action: 'update',
          before: { version: 1, status: 'active' },
          after: { version: 2, status: 'active' },
        },
        {
          entityId: v2.id,
          action: 'create',
          before: null,
          after: { version: 2, status: 'active' },
        },
      ]);
      const history = await get<{ items: Vision[]; truncated: boolean }>(
        client,
        '/vision/history?limit=1',
      );
      expect(history.items.map((item) => item.id)).toEqual([v2.id]);
      expect(history.truncated).toBe(true);
    });

    it('editar sem status mantém o status atual, mesmo com outra visão ativa', async () => {
      await success(await mutate(client, 'POST', '/vision', { statement: 'Ativa' }), 201);
      const draft = await success<Vision>(
        await mutate(client, 'POST', '/vision', { statement: 'Rascunho', status: 'draft' }),
        201,
      );
      const edited = await success<Vision>(
        await mutate(
          client,
          'PATCH',
          `/vision/${draft.id}`,
          { statement: 'Editado' },
          { version: 1 },
        ),
        201,
      );
      expect(edited).toMatchObject({ status: 'draft', version: 2, statement: 'Editado' });
      expect(await get(client, '/vision')).toMatchObject({ statement: 'Ativa', status: 'active' });
    });
  });

  describe('áreas estratégicas', () => {
    const createArea = async () =>
      success(
        await mutate(client, 'POST', '/areas', {
          areaId: CAREER_AREA,
          description: 'Foco',
          importance: 4,
        }),
        201,
      );

    it('cria, lista com contagem de metas e fixa os erros de criação', async () => {
      expect(await createArea()).toEqual({
        areaId: CAREER_AREA,
        description: 'Foco',
        importance: 4,
        status: 'active',
        version: 1,
      });
      expect(await get(client, '/areas')).toEqual([
        {
          areaId: CAREER_AREA,
          key: 'career',
          name: 'Carreira',
          description: 'Foco',
          importance: 4,
          status: 'active',
          goalCount: 1,
          activeGoalCount: 1,
          version: 1,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        },
      ]);
      await expectError(
        await mutate(client, 'POST', '/areas', { areaId: CAREER_AREA }),
        409,
        'CONFLICT',
        'Área estratégica já configurada.',
      );
      await expectError(
        await mutate(client, 'POST', '/areas', { areaId: 'inexistente' }),
        404,
        'NOT_FOUND',
        'Área da vida não encontrada.',
      );
    });

    it('PATCH preserva omitidos, aceita null, audita e é idempotente', async () => {
      await createArea();
      const path = `/areas/${CAREER_AREA}`;
      const first200 = await mutate(
        client,
        'PATCH',
        path,
        { importance: 2 },
        { version: 1, key: 'area-patch' },
      );
      const updated = await success(first200, 200);
      expect(updated).toEqual({
        areaId: CAREER_AREA,
        description: 'Foco',
        importance: 2,
        status: 'active',
        version: 2,
      });
      const replay = await mutate(
        client,
        'PATCH',
        path,
        { importance: 2 },
        { version: 1, key: 'area-patch' },
      );
      expect(replay.headers.get('Idempotent-Replayed')).toBe('true');
      expect(await success(replay, 200)).toEqual(updated);

      expect(
        await success(
          await mutate(client, 'PATCH', path, { description: null }, { version: 2 }),
          200,
        ),
      ).toMatchObject({ description: null, importance: 2, version: 3 });
      expect(await audits('strategic_area', userId)).toEqual([
        {
          entityId: CAREER_AREA,
          action: 'create',
          before: null,
          after: { importance: 4, status: 'active' },
        },
        {
          entityId: CAREER_AREA,
          action: 'update',
          before: { importance: 4, status: 'active' },
          after: { areaId: CAREER_AREA, importance: 2, status: 'active', version: 2 },
        },
        {
          entityId: CAREER_AREA,
          action: 'update',
          before: { importance: 2, status: 'active' },
          after: { areaId: CAREER_AREA, importance: 2, status: 'active', version: 3 },
        },
      ]);
    });

    it('PATCH fixa os erros de inexistente e de versão', async () => {
      const path = `/areas/${CAREER_AREA}`;
      await expectError(
        await mutate(client, 'PATCH', path, { importance: 2 }, { version: 1 }),
        404,
        'NOT_FOUND',
        'Área estratégica não encontrada.',
      );
      await createArea();
      for (const options of [{}, { version: 9 }]) {
        await expectError(
          await mutate(client, 'PATCH', path, { importance: 2 }, options),
          409,
          'CONFLICT',
          'Área foi alterada por outra operação.',
        );
      }
    });
  });

  describe('metas estratégicas', () => {
    it('cria com padrões, lista em ordem e fixa os erros de criação', async () => {
      const created = await success(
        await mutate(client, 'POST', '/goals', { goalId: GOAL_B }),
        201,
      );
      expect(created).toMatchObject({
        goalId: GOAL_B,
        visionId: null,
        horizon: 'medium',
        importance: 3,
        reviewCadenceDays: 90,
        results: [],
        title: 'Meta B',
        declaredPriority: 4,
        goalStatus: 'active',
        progressPercent: null,
        targetDate: '2026-12-31',
        version: 1,
      });
      await success(await mutate(client, 'POST', '/goals', { goalId: GOAL_A, importance: 5 }), 201);
      const listed = await get<{ goalId: string }[]>(client, '/goals');
      expect(listed.map((goal) => goal.goalId)).toEqual([GOAL_A, GOAL_B]);
      expect(listed[1]).toEqual(created);

      await expectError(
        await mutate(client, 'POST', '/goals', { goalId: GOAL_A }),
        409,
        'CONFLICT',
        'Objetivo já possui camada estratégica.',
      );
      await expectError(
        await mutate(client, 'POST', '/goals', { goalId: 'inexistente' }),
        404,
        'NOT_FOUND',
        'Objetivo não encontrado.',
      );
    });

    it('recusa visão inexistente na criação', async () => {
      await expectError(
        await mutate(client, 'POST', '/goals', { goalId: GOAL_A, visionId: 'inexistente' }),
        404,
        'NOT_FOUND',
        'Visão não encontrada.',
      );
    });

    it('PATCH preserva omitidos, vincula visão e audita', async () => {
      const vision = await success<Vision>(
        await mutate(client, 'POST', '/vision', { statement: 'Visão' }),
        201,
      );
      await success(
        await mutate(client, 'POST', '/goals', {
          goalId: GOAL_A,
          importance: 5,
          horizon: 'long',
          results: ['Resultado'],
        }),
        201,
      );
      const id = await strategicGoalId(GOAL_A);
      // A resposta expõe `resultsJson` (texto), não `results`: é o contrato atual.
      expect(
        await success(
          await mutate(
            client,
            'PATCH',
            `/goals/${GOAL_A}`,
            { visionId: vision.id, importance: 1 },
            { version: 1 },
          ),
          200,
        ),
      ).toEqual({
        goalId: GOAL_A,
        visionId: vision.id,
        horizon: 'long',
        importance: 1,
        reviewCadenceDays: 90,
        resultsJson: '["Resultado"]',
        version: 2,
      });
      await success(
        await mutate(client, 'PATCH', `/goals/${GOAL_A}`, { visionId: null }, { version: 2 }),
        200,
      );
      expect((await get<unknown[]>(client, '/goals'))[0]).toMatchObject({
        visionId: null,
        importance: 1,
        results: ['Resultado'],
        version: 3,
      });
      expect(await audits('strategic_goal', userId)).toEqual([
        {
          entityId: id,
          action: 'create',
          before: null,
          after: { goalId: GOAL_A, importance: 5 },
        },
        { entityId: id, action: 'update', before: { importance: 5 }, after: { importance: 1 } },
        { entityId: id, action: 'update', before: { importance: 1 }, after: { importance: 1 } },
      ]);
    });

    it('PATCH fixa os erros de versão e de visão inexistente', async () => {
      await success(await mutate(client, 'POST', '/goals', { goalId: GOAL_A }), 201);
      const path = `/goals/${GOAL_A}`;
      for (const options of [{}, { version: 9 }]) {
        await expectError(
          await mutate(client, 'PATCH', path, { importance: 2 }, options),
          409,
          'CONFLICT',
          'Objetivo estratégico foi alterado.',
        );
      }
      await expectError(
        await mutate(client, 'PATCH', path, { visionId: 'inexistente' }, { version: 1 }),
        404,
        'NOT_FOUND',
        'Visão não encontrada.',
      );
    });

    it('PATCH recebe o goalId, o mesmo id que a API devolve, e não o id interno', async () => {
      const created = await success<{ goalId: string }>(
        await mutate(client, 'POST', '/goals', { goalId: GOAL_A }),
        201,
      );
      await success(
        await mutate(
          client,
          'PATCH',
          `/goals/${created.goalId}`,
          { importance: 2 },
          { version: 1 },
        ),
        200,
      );
      await expectError(
        await mutate(
          client,
          'PATCH',
          `/goals/${await strategicGoalId(GOAL_A)}`,
          { importance: 1 },
          { version: 2 },
        ),
        404,
        'NOT_FOUND',
        'Objetivo estratégico não encontrado.',
      );
    });
  });
});
