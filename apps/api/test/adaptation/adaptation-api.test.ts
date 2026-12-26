import { beforeEach, describe, expect, it } from 'vitest';
import seedSql from '../../../../packages/db/src/seed.sql?raw';
import {
  all,
  applyCurrentSchema,
  executeSql,
  resetDatabase,
  run,
  type Binding,
} from '../db/helpers';
import { bodyOf, newClient, performSetup, type Client } from '../auth/helpers';

const NOW = new Date();
const NOW_ISO = NOW.toISOString();
const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE_ID = 'src_manual';

function isoDaysAgo(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString();
}
function localDaysAgo(days: number): string {
  return isoDaysAgo(days).slice(0, 10);
}
function localDaysAhead(days: number): string {
  return new Date(NOW.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

async function sql(strings: TemplateStringsArray, ...values: Binding[]): Promise<void> {
  const statement = strings.reduce(
    (acc, part, index) => acc + part + (index < values.length ? '?' : ''),
    '',
  );
  await run(statement, ...values);
}

function params(values: Record<string, string | number | boolean>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) search.set(key, String(value));
  return `?${search.toString()}`;
}

function expectKeys(value: unknown, keys: readonly string[]): void {
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  expect(Object.keys(value as Record<string, unknown>).sort()).toEqual([...keys].sort());
}

async function expectError(response: Response, code: string): Promise<void> {
  expect(await bodyOf(response)).toMatchObject({ error: { code } });
}

let client: Client;

async function setup(): Promise<void> {
  await resetDatabase();
  await applyCurrentSchema();
  await executeSql(seedSql);
  client = (await performSetup()).client;
}

async function seedExecutionPressure(): Promise<void> {
  // Cria tarefas atrasadas/bloqueadas para gerar desvio determinístico.
  for (let i = 0; i < 3; i += 1) {
    const id = `00000000-0000-4000-8000-00000000010${i}`;
    await sql`INSERT INTO tasks (id, title, status, priority, due_date, source_id, created_at, updated_at)
      VALUES (${id}, ${`Tarefa atrasada ${i}`}, ${'todo'}, ${'high'}, ${localDaysAgo(5 + i)}, ${SOURCE_ID}, ${isoDaysAgo(10)}, ${NOW_ISO})`;
  }
  await sql`INSERT INTO tasks (id, title, status, priority, source_id, created_at, updated_at)
    VALUES (${'00000000-0000-4000-8000-000000000120'}, ${'Tarefa bloqueada'}, ${'blocked'}, ${'medium'}, ${SOURCE_ID}, ${isoDaysAgo(3)}, ${NOW_ISO})`;
  // Capacidade declarada para evitar limitação dominante.
  await sql`INSERT INTO capacity_profiles (id, weekly_minutes, contingency_percent, is_active, source_id, created_at, updated_at)
    VALUES (${'00000000-0000-4000-8000-000000000200'}, ${600}, ${10}, ${1}, ${SOURCE_ID}, ${NOW_ISO}, ${NOW_ISO})`;
}

async function firstProposalId(): Promise<string> {
  const response = await client.request('/adaptation/proposals');
  expect(response.status).toBe(200);
  const body = await bodyOf<{ data: Array<{ id: string }> }>(response);
  expect(body.data.length).toBeGreaterThan(0);
  return body.data[0]!.id;
}

describe('Rotas de adaptação (Delivery 27)', () => {
  beforeEach(async () => {
    await setup();
  }, 30_000);

  it('exige autenticação em rotas de leitura e mutação', async () => {
    const anonymous = await newClient();
    const paths = [
      '/adaptation/dashboard',
      '/adaptation/proposals',
      '/adaptation/scenarios',
      '/adaptation/history',
    ];
    for (const path of paths) {
      const response = await anonymous.request(path);
      expect(response.status, path).toBe(401);
      await expectError(response, 'UNAUTHENTICATED');
    }
    const mutation = await anonymous.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId: 'p1', action: 'accept', version: 1 },
      skipCsrf: false,
    });
    expect(mutation.status).toBe(401);
  });

  it('rejeita query inválida com Zod estrito', async () => {
    const bad = await client.request('/adaptation/dashboard?unexpected=1');
    expect(bad.status).toBe(400);
    await expectError(bad, 'VALIDATION_ERROR');

    const inverted = await client.request(
      `/adaptation/dashboard${params({ from: localDaysAhead(1), to: localDaysAgo(1) })}`,
    );
    expect(inverted.status).toBe(400);
    await expectError(inverted, 'VALIDATION_ERROR');
  });

  it('retorna dashboard com shape allowlisted e limitações explícitas', async () => {
    await seedExecutionPressure();
    const response = await client.request('/adaptation/dashboard');
    expect(response.status).toBe(200);
    const { data } = await bodyOf<{ data: Record<string, unknown> }>(response);
    expectKeys(data, [
      'today',
      'periods',
      'deviations',
      'impacts',
      'constraints',
      'proposals',
      'algorithms',
      'limitations',
    ]);
    expect(Array.isArray(data.proposals)).toBe(true);
    expect(Array.isArray(data.limitations)).toBe(true);
    const limitations = data.limitations as string[];
    expect(limitations.join(' ')).toContain('Nenhuma ação é executada automaticamente');
  });

  it('lista propostas e cenários derivados sem ação automática', async () => {
    await seedExecutionPressure();
    const proposalsRes = await client.request('/adaptation/proposals');
    expect(proposalsRes.status).toBe(200);
    const proposals = await bodyOf<{ data: Array<Record<string, unknown>> }>(proposalsRes);
    expect(proposals.data.length).toBeGreaterThan(0);
    expectKeys(proposals.data[0]!, [
      'id',
      'status',
      'kind',
      'title',
      'summary',
      'reason',
      'recommendedAction',
      'severity',
      'confidence',
      'confidenceScore',
      'period',
      'deviationIds',
      'impactIds',
      'constraints',
      'alternatives',
      'simulations',
      'evidence',
      'sources',
      'limitations',
      'cannotConclude',
      'algorithmVersion',
    ]);

    const scenariosRes = await client.request('/adaptation/scenarios');
    expect(scenariosRes.status).toBe(200);
    const scenarios = await bodyOf<{ data: Array<Record<string, unknown>> }>(scenariosRes);
    expect(scenarios.data.length).toBeGreaterThan(0);
    expect(scenarios.data[0]).toMatchObject({
      proposalId: expect.any(String),
      proposalTitle: expect.any(String),
    });
  });

  it('registra decisão com idempotência, If-Match e auditoria atômica', async () => {
    await seedExecutionPressure();
    const proposalId = await firstProposalId();
    const headers = {
      'Idempotency-Key': `adaptation-1-${crypto.randomUUID()}`,
      'If-Match': '"1"',
    };

    const first = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'accept', note: 'Teste', version: 1 },
      headers,
    });
    expect(first.status).toBe(201);
    expect(first.headers.get('Idempotent-Replayed')).toBeNull();
    const firstBody = await bodyOf<{ data: Record<string, unknown> }>(first);
    expect(firstBody.data).toMatchObject({
      proposalId,
      action: 'accept',
      note: 'Teste',
      actor: 'user',
      version: 1,
    });

    const replay = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'accept', note: 'Teste', version: 1 },
      headers,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('Idempotent-Replayed')).toBe('true');
    expect(await bodyOf(replay)).toEqual(firstBody);

    const rows = await all<{ proposal_id: string; action: string; version: number }>(
      'SELECT proposal_id, action, version FROM adaptation_decisions',
    );
    expect(rows).toEqual([{ proposal_id: proposalId, action: 'accept', version: 1 }]);

    const audits = await all<{ entity_type: string; action: string }>(
      "SELECT entity_type, action FROM audit_log WHERE entity_type = 'adaptation_decision'",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entity_type: 'adaptation_decision', action: 'create' });
  });

  it('rejeita versão desatualizada com 409', async () => {
    await seedExecutionPressure();
    const proposalId = await firstProposalId();
    const first = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'accept', version: 1 },
      headers: { 'Idempotency-Key': `adaptation-v1-${crypto.randomUUID()}` },
    });
    expect(first.status).toBe(201);

    const stale = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'reject', version: 2 },
      headers: {
        'Idempotency-Key': `adaptation-v2-${crypto.randomUUID()}`,
        'If-Match': '"2"',
      },
    });
    expect(stale.status).toBe(409);
    await expectError(stale, 'CONFLICT');
  });

  it('valida CSRF, body estrito e If-Match divergente', async () => {
    await seedExecutionPressure();
    const proposalId = await firstProposalId();

    const noCsrf = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'accept', version: 1 },
      headers: { 'Idempotency-Key': `adaptation-csrf-${crypto.randomUUID()}` },
      skipCsrf: true,
    });
    expect(noCsrf.status).toBe(403);
    await expectError(noCsrf, 'CSRF_TOKEN_INVALID');

    const extra = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'accept', version: 1, unexpected: true },
      headers: { 'Idempotency-Key': `adaptation-extra-${crypto.randomUUID()}` },
    });
    expect(extra.status).toBe(400);
    await expectError(extra, 'VALIDATION_ERROR');

    const mismatch = await client.request('/adaptation/decisions', {
      method: 'POST',
      json: { proposalId, action: 'accept', version: 1 },
      headers: {
        'Idempotency-Key': `adaptation-mm-${crypto.randomUUID()}`,
        'If-Match': '"2"',
      },
    });
    expect(mismatch.status).toBe(400);
    await expectError(mismatch, 'VALIDATION_ERROR');
  });

  it('pagina histórico por cursor sem duplicar itens', async () => {
    await seedExecutionPressure();
    // Cria decisões distintas gerando propostas diferentes? Propostas são por grupo/kind/período.
    // Para paginação, inserimos diretamente duas decisões com snapshots válidos.
    const p1 = await firstProposalId();
    const proposalRes = await client.request('/adaptation/proposals');
    const proposal = (await bodyOf<{ data: Array<Record<string, unknown>> }>(proposalRes)).data[0]!;
    const snapshot = JSON.stringify(proposal);
    const now = NOW_ISO;
    await sql`INSERT INTO adaptation_decisions (
      id, proposal_id, action, status, note, proposal_kind, proposal_title, severity, confidence,
      period_from, period_to, algorithm_version, proposal_snapshot_json, version, source_id, created_at, updated_at
    ) VALUES (
      ${'00000000-0000-4000-8000-000000009001'}, ${'hist-p1'}, ${'accept'}, ${'accepted'}, ${null},
      ${String(proposal.kind)}, ${String(proposal.title)}, ${String(proposal.severity)}, ${String(proposal.confidence)},
      ${'2026-11-01'}, ${'2026-11-30'}, ${String(proposal.algorithmVersion)}, ${snapshot}, ${1}, ${SOURCE_ID}, ${now}, ${'2026-11-25T10:00:00.000Z'}
    )`;
    await sql`INSERT INTO adaptation_decisions (
      id, proposal_id, action, status, note, proposal_kind, proposal_title, severity, confidence,
      period_from, period_to, algorithm_version, proposal_snapshot_json, version, source_id, created_at, updated_at
    ) VALUES (
      ${'00000000-0000-4000-8000-000000009002'}, ${'hist-p2'}, ${'defer'}, ${'deferred'}, ${null},
      ${String(proposal.kind)}, ${String(proposal.title)}, ${String(proposal.severity)}, ${String(proposal.confidence)},
      ${'2026-11-01'}, ${'2026-11-30'}, ${String(proposal.algorithmVersion)}, ${snapshot}, ${1}, ${SOURCE_ID}, ${now}, ${'2026-11-24T10:00:00.000Z'}
    )`;
    void p1;

    const first = await bodyOf<{
      data: Array<{ decision: { proposalId: string } }>;
      meta: { hasMore: boolean; nextCursor?: string };
    }>(await client.request(`/adaptation/history${params({ limit: 1 })}`));
    expect(first.data).toHaveLength(1);
    expect(first.meta.hasMore).toBe(true);
    expect(first.meta.nextCursor).toBeTruthy();

    const second = await bodyOf<{
      data: Array<{ decision: { proposalId: string } }>;
      meta: { hasMore: boolean };
    }>(
      await client.request(
        `/adaptation/history${params({ limit: 1, cursor: first.meta.nextCursor as string })}`,
      ),
    );
    expect(second.data).toHaveLength(1);
    expect(second.data[0]!.decision.proposalId).not.toBe(first.data[0]!.decision.proposalId);
  });
});
