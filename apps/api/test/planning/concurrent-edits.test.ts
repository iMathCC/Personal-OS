import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../src/app';
import { ORIGIN, type Client } from '../auth/helpers';
import { all, testDb } from '../db/helpers';
import {
  CAREER_AREA,
  expectError,
  GOAL_A,
  GOAL_B,
  mutate,
  setupPlanning,
  success,
} from './characterization-helpers';

/**
 * Duas edições partem da mesma versão. A vencedora é gravada exatamente entre a
 * leitura e o lote da perdedora, o que torna a corrida determinística.
 */

/** O lote de uma mutação idempotente tem ao menos seis instruções; os demais são menores. */
const MIN_MUTATION_BATCH = 6;

const CONFLICT = 'Versão divergente ou recurso já modificado; recarregue e tente novamente.';

const TABLES = [
  'life_vision_versions',
  'strategic_area_profiles',
  'strategic_goals',
  'planning_cycles',
  'planning_cycle_objectives',
  'planning_cycle_reviews',
  'capacity_profiles',
  'capacity_unavailability',
  'audit_log',
  'idempotency_keys',
];

async function databaseState(): Promise<Record<string, unknown[]>> {
  const state: Record<string, unknown[]> = {};
  for (const table of TABLES) state[table] = await all(`SELECT * FROM ${table} ORDER BY rowid`);
  return state;
}

function envWithHook(beforeMutation: () => Promise<void>) {
  const database = testDb();
  let pending = true;
  const hooked = new Proxy(database, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (pending && statements.length >= MIN_MUTATION_BATCH) {
            pending = false;
            await beforeMutation();
          }
          return target.batch(statements);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...env, DB: hooked };
}

interface Edit {
  method: 'POST' | 'PATCH';
  path: string;
  json: unknown;
  version?: number;
}

describe('edições simultâneas em Planning', () => {
  let client: Client;

  beforeEach(async () => {
    ({ client } = await setupPlanning());
  });

  /** Confere que a perdedora recebe 409 e que o banco fica como a vencedora deixou. */
  async function expectLoserRejected(winner: Edit, loser: Edit, message = CONFLICT): Promise<void> {
    let afterWinner: Record<string, unknown[]> | undefined;
    const response = await app.request(
      `${ORIGIN}/api/v1/planning${loser.path}`,
      {
        method: loser.method,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          'CF-Connecting-IP': '203.0.113.10',
          'User-Agent': 'Mozilla/5.0',
          Cookie: Object.entries(client.cookies)
            .map(([name, value]) => `${name}=${value}`)
            .join('; '),
          'X-CSRF-Token': client.csrf,
          'Idempotency-Key': 'perdedora',
          ...(loser.version === undefined ? {} : { 'If-Match': String(loser.version) }),
        },
        body: JSON.stringify(loser.json),
      },
      envWithHook(async () => {
        const won = await mutate(client, winner.method, winner.path, winner.json, {
          ...(winner.version === undefined ? {} : { version: winner.version }),
          key: 'vencedora',
        });
        expect(won.status, await won.clone().text()).toBeLessThan(300);
        afterWinner = await databaseState();
      }),
    );
    expect(afterWinner, 'a corrida não aconteceu').toBeDefined();
    await expectError(response, 409, 'CONFLICT', message);
    expect(await databaseState()).toEqual(afterWinner);
  }

  const createCycle = async () =>
    (
      await success<{ id: string }>(
        await mutate(client, 'POST', '/cycles', {
          name: 'Ciclo',
          startDate: '2026-10-05',
          endDate: '2026-11-29',
          goalIds: [GOAL_A],
        }),
        201,
      )
    ).id;

  it('área estratégica', async () => {
    await success(await mutate(client, 'POST', '/areas', { areaId: CAREER_AREA }), 201);
    const edit = { method: 'PATCH', path: `/areas/${CAREER_AREA}`, version: 1 } as const;
    await expectLoserRejected(
      { ...edit, json: { importance: 5 } },
      { ...edit, json: { importance: 1 } },
    );
  });

  it('meta estratégica', async () => {
    await success(await mutate(client, 'POST', '/goals', { goalId: GOAL_A }), 201);
    const edit = { method: 'PATCH', path: `/goals/${GOAL_A}`, version: 1 } as const;
    await expectLoserRejected(
      { ...edit, json: { importance: 5 } },
      { ...edit, json: { importance: 1 } },
    );
  });

  it('ciclo: a perdedora não regrava as metas da vencedora', async () => {
    const id = await createCycle();
    const edit = { method: 'PATCH', path: `/cycles/${id}`, version: 1 } as const;
    await expectLoserRejected(
      { ...edit, json: { goalIds: [GOAL_B], priorityGoalIds: [GOAL_B] } },
      { ...edit, json: { name: 'Perdedora', goalIds: [GOAL_A] } },
    );
    expect(await all('SELECT goal_id, is_priority FROM planning_cycle_objectives')).toEqual([
      { goal_id: GOAL_B, is_priority: 1 },
    ]);
  });

  it('ciclo: transição contra transição', async () => {
    const id = await createCycle();
    const move = { method: 'POST', path: `/cycles/${id}/transition`, version: 1 } as const;
    await expectLoserRejected(
      { ...move, json: { status: 'active' } },
      { ...move, json: { status: 'cancelled' } },
    );
  });

  it('ciclo: edição que perde para uma transição', async () => {
    const id = await createCycle();
    await expectLoserRejected(
      {
        method: 'POST',
        path: `/cycles/${id}/transition`,
        json: { status: 'cancelled' },
        version: 1,
      },
      { method: 'PATCH', path: `/cycles/${id}`, json: { goalIds: [] }, version: 1 },
    );
  });

  it('ciclo: só prioridades não sobrescreve as metas da vencedora', async () => {
    const id = await createCycle();
    const edit = { method: 'PATCH', path: `/cycles/${id}`, version: 1 } as const;
    await expectLoserRejected(
      { ...edit, json: { goalIds: [GOAL_A, GOAL_B], priorityGoalIds: [GOAL_B] } },
      { ...edit, json: { priorityGoalIds: [GOAL_A] } },
    );
  });

  describe('perfil de capacidade', () => {
    const edit = (weeklyMinutes: number, version?: number): Edit => ({
      method: 'POST',
      path: '/capacity/profile',
      json: {
        weeklyMinutes,
        contingencyPercent: 10,
        allocations: [],
        unavailability: [{ from: '2026-12-08', to: '2026-12-08' }],
      },
      ...(version === undefined ? {} : { version }),
    });

    it('substituição do perfil ativo', async () => {
      const first = edit(100);
      await success(await mutate(client, first.method, first.path, first.json), 201);
      await expectLoserRejected(edit(200, 1), edit(300, 1));
    });

    it('primeiro perfil criado por duas requisições', async () => {
      await expectLoserRejected(edit(200), edit(300), 'Recurso já existe.');
    });
  });

  it('revisão do ciclo', async () => {
    const id = await createCycle();
    for (const [index, status] of ['active', 'completed'].entries()) {
      await success(
        await mutate(
          client,
          'POST',
          `/cycles/${id}/transition`,
          { status },
          { version: index + 1 },
        ),
        200,
      );
    }
    await success(await mutate(client, 'POST', '/reviews', { cycleId: id }), 201);
    const edit = { method: 'PATCH', path: `/reviews/${id}`, version: 1 } as const;
    await expectLoserRejected(
      { ...edit, json: { reflections: { learned: 'Vencedora' } } },
      { ...edit, json: { reflections: { learned: 'Perdedora' } } },
    );
  });

  // Com 'active' o índice único já barrava a segunda versão, mas com o texto
  // genérico. Com 'draft' nada barrava: as duas eram gravadas e a perdedora
  // tomava para si o `superseded_by` da versão anterior.
  it.each(['active', 'draft'] as const)('visão: perdedora com status %s', async (status) => {
    const { id } = await success<{ id: string }>(
      await mutate(client, 'POST', '/vision', { statement: 'Original' }),
      201,
    );
    const edit = { method: 'PATCH', path: `/vision/${id}`, version: 1 } as const;
    await expectLoserRejected(
      { ...edit, json: { statement: 'Vencedora' } },
      { ...edit, json: { statement: 'Perdedora', status } },
    );
  });
});
