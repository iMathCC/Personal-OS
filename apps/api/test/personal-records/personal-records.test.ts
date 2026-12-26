import seedSql from '../../../../packages/db/src/seed.sql?raw';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../src/app';
import { bodyOf, newClient, ORIGIN, performSetup, type Client } from '../auth/helpers';
import {
  all,
  applyCurrentSchema,
  executeSql,
  first,
  resetDatabase,
  run,
  testDb,
} from '../db/helpers';

interface Envelope<T> {
  data: T;
}
interface Rec {
  key: string;
  kind: string;
  data: Record<string, unknown>;
  version: number;
}

const OPP = {
  company: 'Acme',
  role: 'Dev',
  stage: 'candidatado',
  appliedOn: '2026-12-01',
  nextStepOn: null,
  nextStep: null,
  url: null,
  notes: null,
};

describe('Registros pessoais (oportunidades, revisão e meta de leitura)', () => {
  let client: Client;
  let seq = 0;

  const ifMatch = (version?: number): Record<string, string> =>
    version === undefined ? {} : { 'If-Match': String(version) };
  const put = (kind: string, key: string, data: unknown, idem?: string, version?: number) => {
    seq += 1;
    return client.request(`/personal-records/${kind}/${key}`, {
      method: 'PUT',
      json: { data },
      headers: { 'Idempotency-Key': idem ?? `pr-${seq}`, ...ifMatch(version) },
    });
  };
  const del = (kind: string, key: string, version?: number) => {
    seq += 1;
    return client.request(`/personal-records/${kind}/${key}`, {
      method: 'DELETE',
      json: {},
      headers: { 'Idempotency-Key': `pr-del-${seq}`, ...ifMatch(version) },
    });
  };
  const list = async (kind: string) =>
    (await bodyOf<Envelope<Rec[]>>(await client.request(`/personal-records?kind=${kind}`))).data;

  beforeEach(async () => {
    await resetDatabase();
    await applyCurrentSchema();
    await executeSql(seedSql);
    client = (await performSetup()).client;
  });

  it('exige autenticação', async () => {
    const anon = await newClient();
    expect((await anon.request('/personal-records?kind=opportunity')).status).toBe(401);
  });

  it('cria, lista, atualiza (versão sobe) e arquiva oportunidade', async () => {
    expect((await put('opportunity', 'o1', OPP)).status).toBe(201);
    expect((await list('opportunity'))[0]?.data.company).toBe('Acme');
    const updated = await put('opportunity', 'o1', { ...OPP, stage: 'entrevista' }, undefined, 1);
    expect(updated.status).toBe(200);
    const rows = await list('opportunity');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.version).toBe(2);
    expect(rows[0]?.data.stage).toBe('entrevista');
    expect((await del('opportunity', 'o1', 2)).status).toBe(200);
    expect(await list('opportunity')).toHaveLength(0);
    expect((await del('opportunity', 'o1')).status).toBe(404);
    const row = await first<{ status: string }>(`SELECT status FROM personal_records`);
    expect(row?.status).toBe('archived');
    // reativa ao salvar de novo
    expect((await put('opportunity', 'o1', OPP)).status).toBe(200);
    expect(await list('opportunity')).toHaveLength(1);
  });

  it('é idempotente com a mesma chave', async () => {
    expect((await put('reading_goal', 'weekly', { pagesPerWeek: 100 }, 'same')).status).toBe(201);
    const again = await put('reading_goal', 'weekly', { pagesPerWeek: 100 }, 'same');
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
    expect(await all(`SELECT id FROM personal_records`)).toHaveLength(1);
  });

  it('rejeita dados inválidos, campos extras, tipo e chave desconhecidos', async () => {
    expect((await put('opportunity', 'o1', { ...OPP, stage: 'x' })).status).toBe(400);
    expect((await put('opportunity', 'o1', { ...OPP, extra: 1 })).status).toBe(400);
    expect((await put('opportunity', 'o1', { ...OPP, url: 'javascript:alert(1)' })).status).toBe(
      400,
    );
    expect((await put('reading_goal', 'weekly', { pagesPerWeek: 0 })).status).toBe(400);
    expect((await put('reading_review', 'n1', { intervalDays: 3 })).status).toBe(400);
    expect((await put('outro', 'k', {})).status).toBe(400);
    expect((await put('opportunity', 'a b', OPP)).status).toBe(400);
    expect(await all(`SELECT id FROM personal_records`)).toHaveLength(0);
  });

  it('a restrição do banco recusa tipo inválido', async () => {
    await expect(
      run(`INSERT INTO personal_records (id, kind, ref_id, data) VALUES ('x','nope','k','{}')`),
    ).rejects.toThrow(/CHECK/);
  });

  it('PUT e DELETE de registro ativo exigem a versão atual', async () => {
    await put('opportunity', 'o1', OPP);
    expect((await put('opportunity', 'o1', { ...OPP, role: 'B' }, undefined, 1)).status).toBe(200);
    for (const version of [undefined, 1, 9]) {
      for (const response of [
        await put('opportunity', 'o1', { ...OPP, role: 'C' }, undefined, version),
        await del('opportunity', 'o1', version),
      ]) {
        expect(response.status).toBe(409);
        expect(await bodyOf(response)).toMatchObject({
          error: { code: 'CONFLICT', message: 'Registro foi alterado por outra operação.' },
        });
      }
    }
    expect(await list('opportunity')).toMatchObject([{ version: 2, data: { role: 'B' } }]);
    expect((await del('opportunity', 'o1', 2)).status).toBe(200);
  });

  it('criar e reativar não exigem versão, mas uma versão antiga enviada é recusada', async () => {
    // Quem editava um registro que outra aba removeu não o recria sem perceber.
    expect((await put('opportunity', 'novo', OPP, undefined, 1)).status).toBe(409);
    await put('opportunity', 'o1', OPP);
    await del('opportunity', 'o1', 1);
    expect((await put('opportunity', 'o1', OPP, undefined, 1)).status).toBe(409);
    expect(await list('opportunity')).toEqual([]);
    expect((await put('opportunity', 'o1', OPP)).status).toBe(200);
    expect(await list('opportunity')).toMatchObject([{ key: 'o1', version: 3 }]);
  });

  it('recusa If-Match malformado', async () => {
    await put('opportunity', 'o1', OPP);
    const response = await client.request('/personal-records/opportunity/o1', {
      method: 'PUT',
      json: { data: OPP },
      headers: { 'Idempotency-Key': 'malformado', 'If-Match': 'abc' },
    });
    expect(response.status).toBe(400);
  });

  it('audita criação, edição, remoção e reativação, uma vez cada', async () => {
    await put('opportunity', 'o1', OPP);
    await put('opportunity', 'o1', { ...OPP, role: 'B' }, undefined, 1);
    await del('opportunity', 'o1', 2);
    await put('opportunity', 'o1', OPP);
    const rows = await all<{ action: string; after_json: string }>(
      `SELECT action, after_json FROM audit_log WHERE entity_type = 'personal_record' ORDER BY id`,
    );
    expect(rows.map((row) => [row.action, JSON.parse(row.after_json) as unknown])).toEqual(
      ['create', 'update', 'delete', 'update'].map((action, index) => [
        action,
        { kind: 'opportunity', key: 'o1', version: index + 1 },
      ]),
    );
  });

  describe('corrida entre leitura e gravação', () => {
    /** Executa `winner` exatamente entre a leitura e o lote da perdedora. */
    async function race(
      method: 'PUT' | 'DELETE',
      version: number | undefined,
      winner: () => Promise<Response>,
    ) {
      const database = testDb();
      let raced = false;
      let expected: unknown;
      const state = async () => ({
        records: await all('SELECT * FROM personal_records ORDER BY id'),
        audit: await all('SELECT * FROM audit_log ORDER BY id'),
        keys: await all('SELECT key FROM idempotency_keys ORDER BY key'),
      });
      const hooked = new Proxy(database, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property === 'batch') {
            return async (statements: D1PreparedStatement[]) => {
              // O lote de uma mutação idempotente tem ao menos seis instruções.
              if (!raced && statements.length >= 6) {
                raced = true;
                expect((await winner()).status).toBeLessThan(300);
                expected = await state();
              }
              return target.batch(statements);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const response = await app.request(
        `${ORIGIN}/api/v1/personal-records/opportunity/o1`,
        {
          method,
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            'CF-Connecting-IP': '203.0.113.10',
            'User-Agent': 'Mozilla/5.0',
            Cookie: Object.entries(client.cookies)
              .map(([name, value]) => `${name}=${value}`)
              .join('; '),
            'X-CSRF-Token': client.csrf,
            'Idempotency-Key': 'perdedora',
            ...ifMatch(version),
          },
          body: JSON.stringify(method === 'PUT' ? { data: { ...OPP, role: 'Perdedora' } } : {}),
        },
        { ...env, DB: hooked },
      );
      expect(raced, 'a corrida não aconteceu').toBe(true);
      expect(response.status).toBe(409);
      expect(await state()).toEqual(expected);
    }
    const winnerEdit = (version?: number) => () =>
      put('opportunity', 'o1', { ...OPP, role: 'Vencedora' }, undefined, version);

    it.each(['PUT', 'DELETE'] as const)('%s que perde não grava nem audita', async (method) => {
      await put('opportunity', 'o1', OPP);
      await race(method, 1, winnerEdit(1));
    });

    it('duas criações simultâneas', () => race('PUT', undefined, winnerEdit()));

    it('duas reativações simultâneas', async () => {
      await put('opportunity', 'o1', OPP);
      await del('opportunity', 'o1', 1);
      await race('PUT', undefined, winnerEdit());
    });
  });

  it('registra auditoria sem o conteúdo', async () => {
    await put('opportunity', 'o1', OPP);
    const audit = await first<{ n: number }>(
      `SELECT count(*) n FROM audit_log WHERE entity_type = 'personal_record' AND after_json NOT LIKE '%Acme%'`,
    );
    expect(Number(audit?.n)).toBe(1);
  });
});
