import { sanitizeAuditJson } from '@personal-os/db';
import { beforeEach, describe, expect, it } from 'vitest';
import { all, run } from '../db/helpers';
import {
  loginWith,
  newClient,
  performSetup,
  reauthWith,
  resetAuthDatabase,
  type SetupResult,
} from './helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();

async function reasons(action: string): Promise<unknown[]> {
  const rows = await all<{ after_json: string }>(
    'SELECT after_json FROM audit_log WHERE action = ? ORDER BY id',
    action,
  );
  return rows.map((row) => JSON.parse(row.after_json));
}

async function insertSession(setup: SetupResult, index: number, expiresIn: number) {
  await run(
    `INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    `sessao-${index}`,
    setup.userId,
    index.toString(16).padStart(64, '0'),
    daysFromNow(-5),
    daysFromNow(-2),
    daysFromNow(expiresIn),
  );
}

describe('motivo na auditoria: definido pelo código', () => {
  let setup: SetupResult;

  beforeEach(async () => {
    await resetAuthDatabase();
    setup = await performSetup();
  });

  it('stale: login revoga sessão vencida', async () => {
    await insertSession(setup, 1, -1);
    expect((await loginWith(await newClient(), setup.authenticator)).status).toBe(200);
    expect(await reasons('session_revoke')).toEqual([{ reason: 'stale' }]);
  });

  it('lru: login acima do limite revoga a sessão menos usada', async () => {
    for (let index = 1; index <= 9; index += 1) await insertSession(setup, index, 30);
    expect((await loginWith(await newClient(), setup.authenticator)).status).toBe(200);
    expect(await reasons('session_revoke')).toEqual([{ reason: 'lru' }]);
  });

  it('user: o usuário encerra outra sessão', async () => {
    await insertSession(setup, 1, 30);
    const response = await setup.client.request('/auth/sessions/sessao-1', { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(await reasons('session_revoke')).toEqual([{ reason: 'user' }]);
  });

  it('recovery: usar um código encerra as sessões', async () => {
    const response = await setup.client.request('/auth/recovery/verify', {
      method: 'POST',
      json: { code: setup.recoveryCodes[0] },
    });
    expect(response.status).toBe(200);
    expect(await reasons('session_revoke')).toEqual([{ reason: 'recovery' }]);
  });

  it('expired_before_new_prepare: rotação vencida é cancelada', async () => {
    await reauthWith(setup.client, setup.authenticator);
    const prepare = () =>
      setup.client.request('/auth/recovery/regenerate/prepare', { method: 'POST', json: {} });
    expect((await prepare()).status).toBe(200);
    await run(
      `UPDATE recovery_code_rotations
       SET created_at = '2026-01-01T00:00:00.000Z', expires_at = '2026-01-01T00:00:01.000Z'`,
    );
    expect((await prepare()).status).toBe(200);
    expect(await reasons('recovery_regenerate_cancel')).toEqual([
      { reason: 'expired_before_new_prepare' },
    ]);
  });
});

describe('motivo na auditoria: texto livre', () => {
  it.each([
    'Troquei de celular',
    'stale porque perdi o aparelho',
    'STALE',
    ' stale ',
    '',
    42,
    null,
    ['stale'],
    { code: 'stale' },
  ])('remove %j', (reason) => {
    expect(sanitizeAuditJson(JSON.stringify({ status: 'x', reason }))).toBe('{"status":"x"}');
  });

  it('remove também em objeto aninhado e não libera outros campos de texto', () => {
    const json = JSON.stringify({
      item: { reason: 'motivo pessoal' },
      Reason: 'motivo pessoal',
      note: 'stale',
      description: 'lru',
    });
    expect(sanitizeAuditJson(json)).toBe('{"item":{}}');
  });
});
