import { beforeEach, describe, expect, it } from 'vitest';
import {
  all,
  applyCurrentSchema,
  executeSql,
  resetDatabase,
  run,
  type Binding,
} from '../db/helpers';
import { bodyOf, newClient, performSetup, type Client } from '../auth/helpers';
import seedSql from '../../../../packages/db/src/seed.sql?raw';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date();
const NOW_ISO = NOW.toISOString();
const TODAY_UTC = NOW_ISO.slice(0, 10);
const HEALTH_AREA_ID = '01a1fb52-0750-73ea-8d9f-13be8d67d2ac';
const FINANCE_AREA_ID = '01a1fb52-074d-7043-a390-755bd43bc886';
const SOURCE_ID = 'src_manual';
const SENSITIVE_TEXT = 'SENTINELA_SENSIVEL_QUE_NAO_DEVE_SAIR_NA_API';

const ALERT_KEYS = [
  'id',
  'type',
  'severity',
  'area',
  'title',
  'reason',
  'detectedAt',
  'state',
  'stateVersion',
  'ruleVersion',
  'entityId',
  'declaredPriority',
  'sources',
  'evidence',
  'explanation',
  'href',
];
const RECOMMENDATION_KEYS = [
  'id',
  'alertId',
  'title',
  'description',
  'reason',
  'expectedImpact',
  'urgency',
  'effortMinutes',
  'sources',
  'confidence',
  'score',
  'declaredPriority',
  'suggestedPriority',
  'limitations',
  'nextAction',
  'explanation',
  'algorithmVersion',
];
const NEXT_ACTION_KEYS = [
  'id',
  'kind',
  'title',
  'why',
  'goalId',
  'projectId',
  'expectedImpact',
  'effortMinutes',
  'blockers',
  'sources',
  'confidence',
  'explanation',
  'algorithmVersion',
];
const REVIEW_KEYS = [
  'kind',
  'period',
  'previous',
  'sections',
  'comparisons',
  'persistedSnapshot',
  'limitations',
  'explanation',
  'algorithmVersion',
];
const DASHBOARD_KEYS = [
  'date',
  'generatedAt',
  'timezone',
  'periods',
  'areas',
  'facts',
  'sufficiency',
  'comparisons',
  'planningExecution',
  'longitudinalIndicators',
  'humanFeedback',
  'alerts',
  'recommendations',
  'nextAction',
  'crossDomainSummary',
  'algorithms',
  'limitations',
];
const EXPLANATION_KEYS = [
  'identified',
  'dataUsed',
  'calculation',
  'missing',
  'period',
  'algorithmVersion',
  'confidence',
  'cannotConclude',
  'limitations',
  'sources',
];

function isoDaysAgo(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString();
}

function localDaysAgo(days: number): string {
  return isoDaysAgo(days).slice(0, 10);
}

function localDaysAhead(days: number): string {
  return new Date(NOW.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

function params(values: Record<string, string | number | boolean>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    search.set(key, String(value));
  }
  return `?${search.toString()}`;
}

async function sql(strings: TemplateStringsArray, ...values: Binding[]): Promise<void> {
  const statement = strings.reduce(
    (acc, part, index) => acc + part + (index < values.length ? '?' : ''),
    '',
  );
  await run(statement, ...values);
}

function keySet(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort();
}

function expectKeys(value: unknown, keys: readonly string[]): void {
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  expect(keySet(value as Record<string, unknown>)).toEqual([...keys].sort());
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

async function setupAlertData(): Promise<void> {
  await sql`INSERT INTO goals (id, area_id, title, horizon, status, priority, start_date, target_date, manual_progress, source_id, created_at, updated_at)
    VALUES (${'goal-stale-health-000000001'}, ${HEALTH_AREA_ID}, ${'Meta de saúde parada'}, ${'medium'}, ${'active'}, ${3}, ${localDaysAgo(75)}, ${localDaysAhead(20)}, ${0}, ${SOURCE_ID}, ${isoDaysAgo(75)}, ${isoDaysAgo(40)})`;
  await sql`INSERT INTO goals (id, area_id, title, horizon, status, priority, start_date, target_date, manual_progress, source_id, created_at, updated_at)
    VALUES (${'goal-stale-finance-00000001'}, ${FINANCE_AREA_ID}, ${'Meta financeira parada'}, ${'short'}, ${'paused'}, ${2}, ${localDaysAgo(70)}, ${localDaysAhead(10)}, ${null}, ${SOURCE_ID}, ${isoDaysAgo(70)}, ${isoDaysAgo(35)})`;
  await sql`INSERT INTO goals (id, area_id, title, horizon, status, priority, start_date, target_date, manual_progress, source_id, created_at, updated_at)
    VALUES (${'goal-active-health-00000001'}, ${HEALTH_AREA_ID}, ${'Meta de saúde andando'}, ${'medium'}, ${'active'}, ${4}, ${localDaysAgo(10)}, ${localDaysAhead(50)}, ${50}, ${SOURCE_ID}, ${isoDaysAgo(10)}, ${NOW_ISO})`;
  await sql`INSERT INTO reading_materials (id, title, source_id) VALUES (${'material-sensitive-00000001'}, ${'Material com anotação sensível'}, ${SOURCE_ID})`;
  await sql`INSERT INTO reading_notes (id, material_id, date, content, source_id)
    VALUES (${'note-sensitive-000000000001'}, ${'material-sensitive-00000001'}, ${TODAY_UTC}, ${SENSITIVE_TEXT}, ${SOURCE_ID})`;
}

function decisionPaths(): readonly string[] {
  return [
    '/intelligence/life-dashboard',
    '/intelligence/cross-domain',
    '/intelligence/catalog',
    '/intelligence/alerts',
    '/intelligence/recommendations',
    '/intelligence/next-actions',
    '/intelligence/performance-review?kind=weekly',
    '/intelligence/performance',
    '/intelligence/alerts/not-real/acknowledge',
    '/intelligence/alerts/not-real/dismiss',
  ];
}

async function firstAlertId(): Promise<string> {
  const response = await client.request(`/intelligence/alerts${params(alertPeriod())}`);
  const body = await bodyOf<{ data: Array<{ id?: unknown }> }>(response);
  expect(response.status).toBe(200);
  expect(body.data.length).toBeGreaterThan(0);
  const first = body.data[0];
  if (!first || typeof first.id !== 'string') {
    throw new Error('Esperava um alerta com id no resultado');
  }
  return first.id;
}

function alertPeriod(): { from: string; to: string } {
  return { from: localDaysAgo(7), to: localDaysAhead(1) };
}

describe('Rotas de decisão (Delivery 18)', () => {
  beforeEach(async () => {
    await setup();
  }, 30_000);

  describe('autenticação e isolamento', () => {
    it('todas as rotas de decisão exigem sessão autenticada', async () => {
      const anonymous = await newClient();
      for (const path of decisionPaths()) {
        const isMutation = path.endsWith('/acknowledge') || path.endsWith('/dismiss');
        const response = await anonymous.request(path, {
          method: isMutation ? 'POST' : 'GET',
          json: isMutation ? { version: 1 } : undefined,
          skipCsrf: !isMutation,
        });
        expect(response.status, path).toBe(401);
        await expectError(response, 'UNAUTHENTICATED');
      }
    });

    it('isola os dados por sujeito (quando múltiplos subjects são suportados)', async () => {
      // O bootstrap deste projeto é single-tenant (X-Setup-Token, uma única vez):
      // os helpers não criam um segundo sujeito para um teste de isolamento HTTP.
      // O isolamento é verificado indiretamente: as queries filtram por subject e
      // a mutação altera somente o alerta cujo id foi informado na URL.
      await setupAlertData();
      const alerts = await bodyOf<{ data: unknown[] }>(
        await client.request(`/intelligence/alerts${params(alertPeriod())}`),
      );
      expect(alerts.data.length).toBeGreaterThan(0);

      const alertId = await firstAlertId();
      const otherId = alerts.data
        .map((item) => (item as { id?: unknown }).id)
        .find((id) => typeof id === 'string' && id !== alertId);
      expect(otherId).toBeDefined();
      if (typeof otherId !== 'string') return;

      const response = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers: { 'Idempotency-Key': `decision-isolation-${crypto.randomUUID()}` },
      });
      expect(response.status).toBe(200);
      const states = await all<{ alert_id: string; state: string }>(
        'SELECT alert_id, state FROM intelligence_alert_states',
      );
      expect(states).toEqual([{ alert_id: alertId, state: 'acknowledged' }]);
      expect(states.some((state) => state.alert_id === otherId)).toBe(false);
    });
  });

  describe('validação de query com Zod estrito', () => {
    it('rejeita chaves desconhecidas com 400', async () => {
      const paths = [
        '/intelligence/life-dashboard',
        '/intelligence/cross-domain',
        '/intelligence/catalog',
        '/intelligence/alerts',
        '/intelligence/recommendations',
        '/intelligence/next-actions',
        '/intelligence/performance-review?kind=weekly',
        '/intelligence/performance',
      ];
      for (const path of paths) {
        const separator = path.includes('?') ? '&' : '?';
        const response = await client.request(`${path}${separator}unexpected=1`);
        expect(response.status, path).toBe(400);
        await expectError(response, 'VALIDATION_ERROR');
      }
    });

    it('rejeita comparison inválido e datas invertidas', async () => {
      const invalidComparison = await client.request(
        `/intelligence/alerts${params({ comparison: 'year_over_year' })}`,
      );
      expect(invalidComparison.status).toBe(400);
      await expectError(invalidComparison, 'VALIDATION_ERROR');

      const inverted = await client.request(
        `/intelligence/alerts${params({ from: TODAY_UTC, to: localDaysAgo(7) })}`,
      );
      expect(inverted.status).toBe(400);
      await expectError(inverted, 'VALIDATION_ERROR');
    });

    it('rejeita limit fora da faixa e cursor maior que 256 caracteres', async () => {
      for (const limit of [0, 201]) {
        const response = await client.request(`/intelligence/alerts${params({ limit })}`);
        expect(response.status, `limit=${limit}`).toBe(400);
        await expectError(response, 'VALIDATION_ERROR');
      }

      const cursor = await client.request(
        `/intelligence/alerts${params({ cursor: 'x'.repeat(257) })}`,
      );
      expect(cursor.status).toBe(400);
      await expectError(cursor, 'VALIDATION_ERROR');
    });

    it('review sem kind é rejeitado e financeLimitCents é aceito', async () => {
      const missingKind = await client.request('/intelligence/performance-review');
      expect(missingKind.status).toBe(400);
      await expectError(missingKind, 'VALIDATION_ERROR');

      const withLimit = await client.request(
        `/intelligence/recommendations${params({ financeLimitCents: 10_000 })}`,
      );
      expect(withLimit.status).toBe(200);
      const body = await bodyOf<{ data: unknown }>(withLimit);
      expect(body.data).toBeDefined();
    });
  });

  describe('dashboard sem dados', () => {
    it('retorna alerts vazios e insufficient_data sem inventar números', async () => {
      const response = await client.request('/intelligence/life-dashboard');
      expect(response.status).toBe(200);
      const { data } = await bodyOf<{ data: Record<string, unknown> }>(response);
      expectKeys(data, DASHBOARD_KEYS);
      expect(data.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(data.timezone).toBe('America/Sao_Paulo');
      expect(data.alerts).toEqual([]);
      const comparisons = data.comparisons as Array<Record<string, unknown>>;
      expect(comparisons.length).toBeGreaterThan(0);
      for (const comparison of comparisons) {
        expect(comparison.status).toBe('insufficient_data');
        expect(comparison.current).toBeNull();
        expect(comparison.previous).toBeNull();
        expect(comparison.changePercent).toBeNull();
      }
      expect(data.crossDomainSummary).toBeInstanceOf(Array);

      const planningExecution = data.planningExecution as Record<string, unknown>;
      expect(planningExecution.algorithmVersion).toBe('planning-execution-v1');
      const peItems = planningExecution.items as Array<Record<string, unknown>>;
      expect(peItems.length).toBeGreaterThan(0);
      for (const item of peItems) {
        expect([
          'not_planned',
          'planned_not_executed',
          'partially_executed',
          'fully_executed',
          'insufficient_evidence',
          'not_applicable',
        ]).toContain(item.state);
      }

      const longitudinal = data.longitudinalIndicators as Array<Record<string, unknown>>;
      expect(longitudinal.length).toBeGreaterThan(0);
      for (const indicator of longitudinal) {
        expect(indicator.direction).toBe('unknown');
        expect(String((indicator.limitations as string[]).join(' '))).toContain(
          '4 observações semanais comparáveis',
        );
      }

      const humanFeedback = data.humanFeedback as Record<string, unknown>;
      expect(humanFeedback.total).toBe(0);
      expect(String(humanFeedback.note)).toContain('não equivale a resultado observado');

      const sufficiency = data.sufficiency as Record<string, Record<string, unknown>>;
      expect(Object.keys(sufficiency).length).toBeGreaterThan(0);
      for (const item of Object.values(sufficiency)) {
        expect(item.status).toBe('insufficient');
      }

      for (const comparison of ['week', 'month', 'quarter'] as const) {
        const compared = await client.request(
          `/intelligence/life-dashboard${params({ comparison })}`,
        );
        expect(compared.status).toBe(200);
        const comparedBody = await bodyOf<{ data: Record<string, unknown> }>(compared);
        const periods = comparedBody.data.periods as Record<string, unknown>;
        expect(periods.comparison).toBe(comparison);
        expect(periods.equivalent).toBe(true);
        expectKeys(periods, [
          'comparison',
          'label',
          'current',
          'previous',
          'currentDays',
          'previousDays',
          'equivalent',
          'algorithmVersion',
        ]);
      }

      const algorithms = data.algorithms as Record<string, unknown>;
      expect(algorithms.earlyWarning).toBe('early-warning-v1');
      expect(algorithms.review).toBe('performance-review-v1');
      for (const value of Object.values(algorithms)) {
        expect(typeof value).toBe('string');
      }

      const nextAction = data.nextAction as Record<string, unknown>;
      expectKeys(nextAction, NEXT_ACTION_KEYS);
      expect(nextAction.kind).toBe('data_collection');
      expect(data.limitations).toBeInstanceOf(Array);
    });

    it('agrega feedback humano de adaptação sem confundir com resultado observado', async () => {
      const now = NOW_ISO;
      const period = { from: '2026-11-23', to: '2026-11-29' };
      const snapshot = JSON.stringify({ kind: 'suggestion', title: 't' });
      await sql`INSERT INTO adaptation_decisions (
        id, proposal_id, action, status, note, proposal_kind, proposal_title, severity, confidence,
        period_from, period_to, algorithm_version, proposal_snapshot_json, version, source_id, created_at, updated_at
      ) VALUES (
        ${'00000000-0000-4000-8000-00000000d001'}, ${'p1'}, ${'accept'}, ${'accepted'}, ${null},
        ${'suggestion'}, ${'T'}, ${'info'}, ${'medium'},
        ${period.from}, ${period.to}, ${'adapt-v1'}, ${snapshot}, ${1}, ${SOURCE_ID}, ${'2026-11-24T10:00:00.000Z'}, ${now}
      )`;
      await sql`INSERT INTO adaptation_decisions (
        id, proposal_id, action, status, note, proposal_kind, proposal_title, severity, confidence,
        period_from, period_to, algorithm_version, proposal_snapshot_json, version, source_id, created_at, updated_at
      ) VALUES (
        ${'00000000-0000-4000-8000-00000000d002'}, ${'p2'}, ${'reject'}, ${'rejected'}, ${null},
        ${'suggestion'}, ${'T2'}, ${'info'}, ${'medium'},
        ${period.from}, ${period.to}, ${'adapt-v1'}, ${snapshot}, ${1}, ${SOURCE_ID}, ${'2026-11-25T10:00:00.000Z'}, ${now}
      )`;
      await sql`INSERT INTO adaptation_decisions (
        id, proposal_id, action, status, note, proposal_kind, proposal_title, severity, confidence,
        period_from, period_to, algorithm_version, proposal_snapshot_json, version, source_id, created_at, updated_at
      ) VALUES (
        ${'00000000-0000-4000-8000-00000000d003'}, ${'p3'}, ${'defer'}, ${'deferred'}, ${null},
        ${'suggestion'}, ${'T3'}, ${'info'}, ${'medium'},
        ${period.from}, ${period.to}, ${'adapt-v1'}, ${snapshot}, ${1}, ${SOURCE_ID}, ${'2026-11-26T10:00:00.000Z'}, ${now}
      )`;

      const response = await client.request(
        `/intelligence/life-dashboard${params({ comparison: 'week', from: period.from, to: period.to })}`,
      );
      expect(response.status).toBe(200);
      const { data } = await bodyOf<{ data: Record<string, unknown> }>(response);
      const humanFeedback = data.humanFeedback as Record<string, unknown>;
      expect(humanFeedback.accepted).toBe(1);
      expect(humanFeedback.rejected).toBe(1);
      expect(humanFeedback.deferred).toBe(1);
      expect(humanFeedback.total).toBe(3);
      expect(String(humanFeedback.note)).toContain('não equivale a resultado observado');
      expect(humanFeedback.algorithmVersion).toBe('human-feedback-v1');
    });
  });

  describe('alertas reais e proibições do DTO', () => {
    beforeEach(async () => {
      await setupAlertData();
    }, 30_000);

    it('gera alerta determinístico com explicação, fontes, evidência e estado inicial', async () => {
      const response = await client.request(`/intelligence/alerts${params(alertPeriod())}`);
      expect(response.status).toBe(200);
      const { data, meta } = await bodyOf<{
        data: Array<Record<string, unknown>>;
        meta: Record<string, unknown>;
      }>(response);
      expect(data.length).toBeGreaterThan(0);
      expect(meta.hasMore).toBe(false);

      const alert = data.find(
        (item) =>
          item.type === 'GOAL_STALE_NO_PROGRESS' && item.entityId === 'goal-stale-health-000000001',
      );
      expect(alert).toBeDefined();
      if (!alert) return;
      expectKeys(alert, ALERT_KEYS);
      expect(alert.id).toMatch(/^[0-9a-z]{1,120}$/);
      expect(alert.ruleVersion).toBe('early-warning-v1');
      expect(alert.severity).toBe('risk');
      expect(alert.area).toBe('health');
      expect(alert.title).toBeTruthy();
      expect(alert.reason).toBeTruthy();
      expect(alert.sources).toEqual(['goals']);
      expect(alert.entityId).toBe('goal-stale-health-000000001');
      expect(alert.state).toBe('open');
      expect(alert.stateVersion).toBeNull();
      expect(alert.href).toBe('/objetivos');
      expect(alert.evidence).toEqual([
        expect.objectContaining({ label: 'Dias sem atualização' }),
        { label: 'Progresso informado', value: 'não' },
      ]);
      expectKeys(alert.explanation, EXPLANATION_KEYS);

      const open = await bodyOf<{ data: Array<{ state: unknown }> }>(
        await client.request(`/intelligence/alerts${params({ ...alertPeriod(), state: 'open' })}`),
      );
      expect(open.data.length).toBeGreaterThan(0);
      expect(open.data.every((item) => item.state === 'open')).toBe(true);
    });

    it('DTOs de alertas, recomendações, próximas ações, review e catálogo não vazam campos extras', async () => {
      const alerts = await bodyOf<{ data: Array<Record<string, unknown>> }>(
        await client.request(`/intelligence/alerts${params(alertPeriod())}`),
      );
      const recommendations = await bodyOf<{ data: Array<Record<string, unknown>> }>(
        await client.request(`/intelligence/recommendations${params(alertPeriod())}`),
      );
      const actions = await bodyOf<{ data: Array<Record<string, unknown>> }>(
        await client.request(`/intelligence/next-actions${params(alertPeriod())}`),
      );
      const review = await bodyOf<{ data: Record<string, unknown> }>(
        await client.request(
          `/intelligence/performance-review${params({ ...alertPeriod(), kind: 'weekly' })}`,
        ),
      );
      const catalog = await bodyOf<{ data: Array<Record<string, unknown>> }>(
        await client.request('/intelligence/catalog'),
      );
      const crossDomain = await bodyOf<{ data: Array<Record<string, unknown>> }>(
        await client.request(`/intelligence/cross-domain${params(alertPeriod())}`),
      );

      expect(alerts.data.length).toBeGreaterThan(0);
      for (const alert of alerts.data) expectKeys(alert, ALERT_KEYS);
      expect(recommendations.data.length).toBeGreaterThan(0);
      for (const recommendation of recommendations.data) {
        expectKeys(recommendation, RECOMMENDATION_KEYS);
      }
      expect(actions.data.length).toBeGreaterThan(0);
      for (const action of actions.data) expectKeys(action, NEXT_ACTION_KEYS);
      expectKeys(review.data, REVIEW_KEYS);
      expect(catalog.data.length).toBeGreaterThan(0);
      for (const item of catalog.data) {
        expectKeys(item, [
          'id',
          'label',
          'sources',
          'minimumObservations',
          'correlationAllowed',
          'condition',
        ]);
      }
      expect(crossDomain.data.length).toBeGreaterThan(0);
      for (const item of crossDomain.data) expect(item.causality).toBe('not_claimed');

      const endpoints = [
        `/intelligence/life-dashboard${params(alertPeriod())}`,
        `/intelligence/cross-domain${params(alertPeriod())}`,
        '/intelligence/catalog',
        `/intelligence/alerts${params(alertPeriod())}`,
        `/intelligence/recommendations${params(alertPeriod())}`,
        `/intelligence/next-actions${params(alertPeriod())}`,
        `/intelligence/performance-review${params({ ...alertPeriod(), kind: 'weekly' })}`,
      ];
      for (const endpoint of endpoints) {
        const body = await bodyOf<Record<string, unknown>>(await client.request(endpoint));
        expect(JSON.stringify(body), endpoint).not.toContain(SENSITIVE_TEXT);
      }
    });

    it('respeita limit=1, hasMore e cursor sem duplicar resultados', async () => {
      const firstPage = await bodyOf<{
        data: Array<{ id: string }>;
        meta: { hasMore: boolean; nextCursor: string | null };
      }>(await client.request(`/intelligence/alerts${params({ ...alertPeriod(), limit: 1 })}`));
      expect(firstPage.data).toHaveLength(1);
      expect(firstPage.meta.hasMore).toBe(true);
      expect(firstPage.meta.nextCursor).toBeTruthy();

      const secondPage = await bodyOf<{
        data: Array<{ id: string }>;
        meta: { hasMore: boolean; nextCursor: string | null };
      }>(
        await client.request(
          `/intelligence/alerts${params({
            ...alertPeriod(),
            limit: 1,
            cursor: firstPage.meta.nextCursor as string,
          })}`,
        ),
      );
      expect(secondPage.data).toHaveLength(1);
      const firstEntry = firstPage.data[0];
      const secondEntry = secondPage.data[0];
      expect(firstEntry).toBeDefined();
      expect(secondEntry).toBeDefined();
      if (!firstEntry || !secondEntry) return;
      expect(secondEntry.id).not.toBe(firstEntry.id);
      expect(secondEntry.id).toBeTruthy();
    });

    it('dados cross-domain declaram ausência de causalidade', async () => {
      const response = await client.request(`/intelligence/cross-domain${params(alertPeriod())}`);
      expect(response.status).toBe(200);
      const { data, meta } = await bodyOf<{
        data: Array<Record<string, unknown>>;
        meta: { catalog: unknown };
      }>(response);
      expect(data.length).toBeGreaterThan(0);
      expect(data.every((item) => item.causality === 'not_claimed')).toBe(true);
      expect(meta.catalog).toBeInstanceOf(Array);
    });
  });

  describe('mutações de estado dos alertas', () => {
    beforeEach(async () => {
      await setupAlertData();
    }, 30_000);

    it('acknowledge é idempotente e grava estado + auditoria no mesmo lote', async () => {
      const alertId = await firstAlertId();
      const headers = {
        'Idempotency-Key': `decision-ack-${crypto.randomUUID()}`,
        'If-Match': '"1"',
      };

      const first = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers,
      });
      expect(first.status).toBe(200);
      expect(first.headers.get('Idempotent-Replayed')).toBeNull();
      const firstBody = await bodyOf<{ data: Record<string, unknown> }>(first);
      expectKeys(firstBody.data, ['alert', 'state', 'version']);
      expect(firstBody.data.state).toBe('acknowledged');
      expect(firstBody.data.version).toBe(1);
      expectKeys(firstBody.data.alert, ['id', 'state', 'version']);
      expect(firstBody.data.alert).toEqual({ id: alertId, state: 'acknowledged', version: 1 });

      const replay = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers,
      });
      expect(replay.status).toBe(200);
      expect(replay.headers.get('Idempotent-Replayed')).toBe('true');
      expect(await bodyOf(replay)).toEqual(firstBody);

      const stateRows = await all<{
        alert_id: string;
        state: string;
        version: number;
        rule_version: string;
      }>('SELECT alert_id, state, version, rule_version FROM intelligence_alert_states');
      expect(stateRows).toHaveLength(1);
      expect(stateRows[0]).toEqual({
        alert_id: alertId,
        state: 'acknowledged',
        version: 1,
        rule_version: 'early-warning-v1',
      });

      const audits = await all<{
        before_json: string | null;
        after_json: string;
        action: string;
      }>(
        "SELECT before_json, after_json, action FROM audit_log WHERE entity_type = 'intelligence_alert_state'",
      );
      expect(audits).toHaveLength(1);
      const audit = audits[0];
      expect(audit).toBeDefined();
      if (!audit) return;
      expect(audit.before_json).toBeNull();
      expect(audit.action).toBe('create');
      const after = JSON.parse(audit.after_json) as Record<string, unknown>;
      expectKeys(after, ['alertId', 'state', 'version', 'rule_version']);
      expect(after).toEqual({
        alertId,
        state: 'acknowledged',
        version: 1,
        rule_version: 'early-warning-v1',
      });
      expect(audit.after_json).not.toContain(SENSITIVE_TEXT);
      expect(JSON.stringify(stateRows)).not.toContain(SENSITIVE_TEXT);

      const listed = await bodyOf<{
        data: Array<{ id: string; state: unknown; stateVersion: unknown }>;
      }>(
        await client.request(
          `/intelligence/alerts${params({ ...alertPeriod(), state: 'acknowledged' })}`,
        ),
      );
      const changed = listed.data.find((alert) => alert.id === alertId);
      expect(changed).toBeDefined();
      expect(changed?.state).toBe('acknowledged');
      expect(changed?.stateVersion).toBe(1);
    });

    it('versão desatualizada retorna 409', async () => {
      const alertId = await firstAlertId();
      const first = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers: {
          'Idempotency-Key': `decision-stale-1-${crypto.randomUUID()}`,
          'If-Match': '1',
        },
      });
      expect(first.status).toBe(200);

      const second = await client.request(`/intelligence/alerts/${alertId}/dismiss`, {
        method: 'POST',
        json: { version: 1 },
        headers: {
          'Idempotency-Key': `decision-stale-2-${crypto.randomUUID()}`,
          'If-Match': '"1"',
        },
      });
      expect(second.status).toBe(200);

      const stale = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers: {
          'Idempotency-Key': `decision-stale-3-${crypto.randomUUID()}`,
          'If-Match': '"1"',
        },
      });
      expect(stale.status).toBe(409);
      await expectError(stale, 'CONFLICT');
    });

    it('body estrito e version inválida retornam 400', async () => {
      const alertId = await firstAlertId();
      const extra = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1, unexpected: true },
        headers: { 'Idempotency-Key': `decision-extra-${crypto.randomUUID()}` },
      });
      expect(extra.status).toBe(400);
      await expectError(extra, 'VALIDATION_ERROR');

      const zero = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 0 },
        headers: { 'Idempotency-Key': `decision-zero-${crypto.randomUUID()}` },
      });
      expect(zero.status).toBe(400);
      await expectError(zero, 'VALIDATION_ERROR');
    });

    it('CSRF ausente retorna 403', async () => {
      const alertId = await firstAlertId();
      const response = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers: { 'Idempotency-Key': `decision-csrf-${crypto.randomUUID()}` },
        skipCsrf: true,
      });
      expect(response.status).toBe(403);
      await expectError(response, 'CSRF_TOKEN_INVALID');
    });

    it('dismiss usa a versão atual e gera version 2 com auditoria before/after', async () => {
      const alertId = await firstAlertId();
      const ack = await client.request(`/intelligence/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        json: { version: 1 },
        headers: { 'Idempotency-Key': `decision-ack-flow-${crypto.randomUUID()}` },
      });
      expect(ack.status).toBe(200);
      const ackBody = await bodyOf<{ data: Record<string, unknown> }>(ack);
      expect(ackBody.data.version).toBe(1);

      // If-Match é a versão lida (1); a mutação produz a versão 2.
      const dismiss = await client.request(`/intelligence/alerts/${alertId}/dismiss`, {
        method: 'POST',
        json: { version: 1 },
        headers: {
          'Idempotency-Key': `decision-dismiss-${crypto.randomUUID()}`,
          'If-Match': 'W/"1"',
        },
      });
      expect(dismiss.status).toBe(200);
      const body = await bodyOf<{ data: Record<string, unknown> }>(dismiss);
      expect(body.data.state).toBe('dismissed');
      expect(body.data.version).toBe(2);

      const states = await all<{ state: string; version: number }>(
        'SELECT state, version FROM intelligence_alert_states',
      );
      expect(states).toEqual([{ state: 'dismissed', version: 2 }]);

      const audits = await all<{ before_json: string | null; after_json: string; action: string }>(
        "SELECT before_json, after_json, action FROM audit_log WHERE entity_type = 'intelligence_alert_state' ORDER BY id",
      );
      expect(audits).toHaveLength(2);
      const audit = audits[1];
      expect(audit).toBeDefined();
      if (!audit || audit.before_json === null) return;
      expect(audit.action).toBe('update');
      const before = JSON.parse(audit.before_json) as Record<string, unknown>;
      const after = JSON.parse(audit.after_json) as Record<string, unknown>;
      expectKeys(before, ['state', 'version', 'rule_version']);
      expect(before).toEqual({
        state: 'acknowledged',
        version: 1,
        rule_version: 'early-warning-v1',
      });
      expectKeys(after, ['alertId', 'state', 'version', 'rule_version']);
      expect(after).toEqual({
        alertId,
        state: 'dismissed',
        version: 2,
        rule_version: 'early-warning-v1',
      });
      expect(audit.after_json).not.toContain(SENSITIVE_TEXT);

      const dismissed = await bodyOf<{ data: Array<{ id: string }> }>(
        await client.request(
          `/intelligence/alerts${params({ ...alertPeriod(), state: 'dismissed' })}`,
        ),
      );
      expect(dismissed.data.map((item) => item.id)).toContain(alertId);
    });
  });

  describe('revisão de desempenho', () => {
    beforeEach(async () => {
      await setupAlertData();
    }, 30_000);

    it('weekly, monthly e quarterly retornam seções, comparações e snapshot', async () => {
      for (const kind of ['weekly', 'monthly', 'quarterly'] as const) {
        const response = await client.request(
          `/intelligence/performance-review${params({ ...alertPeriod(), kind })}`,
        );
        expect(response.status, kind).toBe(200);
        const { data } = await bodyOf<{ data: Record<string, unknown> }>(response);
        expect(data.kind).toBe(kind);
        expectKeys(data, REVIEW_KEYS);
        expectKeys(data.period, ['from', 'to']);
        expectKeys(data.previous, ['from', 'to']);
        expect(data.sections).toBeInstanceOf(Array);
        expect(data.comparisons).toBeInstanceOf(Array);
        expect(typeof data.persistedSnapshot).toBe('boolean');
        expect(data.limitations).toBeInstanceOf(Array);
        expectKeys(data.explanation, EXPLANATION_KEYS);
        expect(data.explanation).not.toMatchObject({ dataUsed: [SENSITIVE_TEXT] });
        expect(JSON.stringify(data)).not.toContain(SENSITIVE_TEXT);
      }
    });
  });

  describe('painel longitudinal de desempenho', () => {
    const PERFORMANCE_KEYS = [
      'date',
      'generatedAt',
      'timezone',
      'periods',
      'domains',
      'indicators',
      'patterns',
      'associations',
      'projections',
      'execution',
      'goals',
      'review',
      'snapshot',
      'limitations',
      'truncated',
      'algorithms',
    ];

    interface PerformancePayload {
      periods: { currentCompleteness: string; limitations: string[] };
      domains: Array<{ available: boolean; recordCount: number }>;
      indicators: Array<{
        id: string;
        currentValue: number | null;
        points: Array<{ value: number | null }>;
      }>;
      associations: Array<{ causality: string }>;
      projections: Array<{ classification: string }>;
      snapshot: { immutable: boolean };
      execution: Array<{ estimatedMinutes: number | null; measuredMinutes: number | null }>;
      limitations: string[];
    }

    async function addStudyHistory(): Promise<void> {
      for (let index = 6; index >= 1; index -= 1) {
        const date = localDaysAgo(index);
        await sql`INSERT INTO study_sessions (id, topic, started_at, local_date, timezone, duration_minutes, source_id, created_at, updated_at)
          VALUES (${`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`}, ${`Estudo ${date}`}, ${`${date}T12:00:00.000Z`}, ${date}, ${'UTC'}, ${10}, ${SOURCE_ID}, ${NOW_ISO}, ${NOW_ISO})`;
      }
    }

    it('devolve DTO allowlist com fatos reais, períodos explícitos e sem vazamento de texto sensível', async () => {
      await setupAlertData();
      await addStudyHistory();
      const response = await client.request(
        `/intelligence/performance${params({ ...alertPeriod(), reviewKind: 'monthly' })}`,
      );
      expect(response.status).toBe(200);
      const { data } = await bodyOf<{ data: PerformancePayload }>(response);
      expectKeys(data, PERFORMANCE_KEYS);
      expect(data.periods.currentCompleteness).toBe('unknown');
      expect(data.periods.limitations.join(' ')).toContain('fim natural');
      expect(data.domains.length).toBeGreaterThan(0);
      expect(data.domains.every((domain) => domain.available === domain.recordCount > 0)).toBe(
        true,
      );
      const studies = data.indicators.find((item) => item.id === 'studies-evolution');
      expect(studies?.currentValue).toBe(60);
      expect(studies?.points.some((point) => point.value === null)).toBe(false);
      expect(data.associations.every((item) => item.causality === 'not_claimed')).toBe(true);
      expect(data.projections.every((item) => item.classification === 'simulation')).toBe(true);
      expect(data.snapshot.immutable).toBe(true);
      expect(data.limitations.join(' ')).toContain('Ausência de registro');
      expect(JSON.stringify(data)).not.toContain(SENSITIVE_TEXT);
    });

    it('marca período corrente incompleto quando não há datas explícitas', async () => {
      const response = await client.request('/intelligence/performance');
      expect(response.status).toBe(200);
      const { data } = await bodyOf<{ data: PerformancePayload }>(response);
      expect(['complete', 'incomplete']).toContain(data.periods.currentCompleteness);
      expect(data.execution).toHaveLength(1);
      expect(data.execution[0]?.estimatedMinutes).toBeNull();
      expect(data.execution[0]?.measuredMinutes).toBeNull();
      expect(data.limitations.join(' ')).toContain('Estimativas não são tempo medido');
    });

    it('rejeita reviewKind inválido e datas invertidas', async () => {
      const invalidKind = await client.request(
        `/intelligence/performance${params({ reviewKind: 'weekly' })}`,
      );
      expect(invalidKind.status).toBe(400);
      await expectError(invalidKind, 'VALIDATION_ERROR');

      const inverted = await client.request(
        `/intelligence/performance${params({ from: TODAY_UTC, to: localDaysAgo(7) })}`,
      );
      expect(inverted.status).toBe(400);
      await expectError(inverted, 'VALIDATION_ERROR');
    });
  });
});
