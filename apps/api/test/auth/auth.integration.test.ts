import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { VirtualAuthenticator } from '../spike/virtual-authenticator';
import {
  addPasskey,
  auditRows,
  bodyOf,
  loginWith,
  ORIGIN,
  performSetup,
  reauthWith,
  registerWithRecovery,
  resetAuthDatabase,
  RP_ID,
  testDb,
} from './helpers';

beforeEach(async () => {
  await resetAuthDatabase();
});

describe('fluxo de autenticação', () => {
  it('executa setup, login, consulta e logout', async () => {
    const setup = await performSetup();

    expect(setup.recoveryCodes).toHaveLength(10);
    expect(new Set(setup.recoveryCodes).size).toBe(10);
    expect(setup.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const me = await setup.client.request('/auth/me');
    expect(me.status).toBe(200);
    const meBody = await bodyOf<{ data: { user: { id: string }; counts: { passkeys: number } } }>(
      me,
    );
    expect(meBody.data.user.id).toBe(setup.userId);
    expect(meBody.data.counts.passkeys).toBe(1);

    const login = await loginWith(setup.client, setup.authenticator);
    expect(login.status).toBe(200);

    const sessions = await setup.client.request('/auth/sessions');
    expect(sessions.status).toBe(200);
    const sessionsBody = await bodyOf<{ data: Array<{ id: string; current: boolean }> }>(sessions);
    expect(sessionsBody.data.length).toBe(2);
    expect(sessionsBody.data.filter((item) => item.current)).toHaveLength(1);

    const logout = await setup.client.request('/auth/logout', { method: 'POST', json: {} });
    expect(logout.status).toBe(200);
    expect(logout.headers.getSetCookie().some((value) => value.includes('Max-Age=0'))).toBe(true);

    const afterLogout = await setup.client.request('/auth/me');
    expect(afterLogout.status).toBe(401);
  });

  it('registra auditoria com requestId e IP hash, sem segredos', async () => {
    const setup = await performSetup();
    const rows = await auditRows();

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.request_id?.startsWith('req_'))).toBe(true);
    expect(rows.every((row) => /^[0-9a-f]{64}$/.test(row.ip_hash ?? ''))).toBe(true);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(setup.sessionToken);
    expect(serialized).not.toContain(setup.recoveryCodes[0] ?? 'nothing');
  });

  it('recupera acesso, revoga sessões e cadastra nova passkey', async () => {
    const setup = await performSetup();
    const recovery = await setup.client.request('/auth/recovery/verify', {
      method: 'POST',
      json: { code: setup.recoveryCodes[0] },
    });
    expect(recovery.status).toBe(200);
    const recoveryBody = await bodyOf<{ data: { recoveryToken: string } }>(recovery);

    expect((await setup.client.request('/auth/me')).status).toBe(401);

    const authenticator = await VirtualAuthenticator.create({ rpId: RP_ID, origin: ORIGIN });
    const registered = await registerWithRecovery(
      setup.client,
      recoveryBody.data.recoveryToken,
      authenticator,
    );
    expect(registered.status).toBe(200);

    const login = await loginWith(setup.client, authenticator);
    expect(login.status).toBe(200);
  });
});

describe('D55.2 auth resiliente', () => {
  it('login discoverable não exige allowCredentials e aceita passkey registrada', async () => {
    const setup = await performSetup();
    const optionsResponse = await setup.client.request('/auth/login/options', {
      method: 'POST',
      json: {},
    });
    expect(optionsResponse.status).toBe(200);
    const optionsBody = await bodyOf<{ data: { options: { allowCredentials?: unknown[] } } }>(
      optionsResponse,
    );
    expect(optionsBody.data.options.allowCredentials ?? []).toEqual([]);

    const login = await loginWith(setup.client, setup.authenticator);
    expect(login.status).toBe(200);
  });

  it('reautentica, adiciona, renomeia e remove passkey com bloqueio da última sem recovery', async () => {
    const setup = await performSetup();

    // Setup/login já marcam reautenticação recente; expira para validar bloqueio.
    await testDb()
      .prepare(
        "UPDATE sessions SET last_reauthenticated_at = '2000-01-01T00:00:00.000Z' WHERE revoked_at IS NULL",
      )
      .run();
    const extra = await VirtualAuthenticator.create({ rpId: RP_ID, origin: ORIGIN });
    const addBefore = await addPasskey(setup.client, extra, 'Extra');
    expect(addBefore.status).toBe(403);

    const reauth = await reauthWith(setup.client, setup.authenticator);
    expect(reauth.status).toBe(200);

    const added = await addPasskey(setup.client, extra, 'Extra');
    expect(added.status).toBe(201);
    const addedBody = await bodyOf<{ data: { id: string; name: string } }>(added);

    const list = await setup.client.request('/auth/passkeys');
    expect(list.status).toBe(200);
    const listBody = await bodyOf<{ data: Array<{ id: string; name: string }> }>(list);
    expect(listBody.data).toHaveLength(2);

    const rename = await setup.client.request(
      `/auth/passkeys/${encodeURIComponent(addedBody.data.id)}`,
      {
        method: 'PATCH',
        json: { name: 'Renomeada' },
      },
    );
    expect(rename.status).toBe(200);

    const list2 = await bodyOf<{ data: Array<{ id: string; name: string }> }>(
      await setup.client.request('/auth/passkeys'),
    );
    expect(list2.data.find((p) => p.id === addedBody.data.id)?.name).toBe('Renomeada');

    // Remove passkey extra - ok
    const remove = await setup.client.request(
      `/auth/passkeys/${encodeURIComponent(addedBody.data.id)}`,
      {
        method: 'DELETE',
      },
    );
    expect(remove.status).toBe(200);

    // Simula ausência de códigos de recuperação disponíveis sem revogar sessões.
    await testDb()
      .prepare("UPDATE recovery_codes SET used_at = '2026-01-01T00:00:00.000Z' WHERE user_id = ?")
      .bind(setup.userId)
      .run();
    const reauth2 = await reauthWith(setup.client, setup.authenticator);
    expect(reauth2.status).toBe(200);

    // Tenta remover última passkey - deve bloquear
    const remaining = await bodyOf<{ data: Array<{ id: string }> }>(
      await setup.client.request('/auth/passkeys'),
    );
    expect(remaining.data).toHaveLength(1);
    const removeLast = await setup.client.request(
      `/auth/passkeys/${encodeURIComponent(remaining.data[0]!.id)}`,
      {
        method: 'DELETE',
      },
    );
    expect(removeLast.status).toBe(409);
  });

  it('expõe status de recovery e regenera com confirmação explícita', async () => {
    const setup = await performSetup();
    const status1 = await setup.client.request('/auth/recovery/status');
    expect(status1.status).toBe(200);
    const s1 = await bodyOf<{
      data: {
        totalCodes: number;
        unusedCodes: number;
        usedCodes: number;
        hasPendingRotation: boolean;
      };
    }>(status1);
    expect(s1.data.totalCodes).toBe(10);
    expect(s1.data.unusedCodes).toBe(10);
    expect(s1.data.hasPendingRotation).toBe(false);

    // sem reauth recente -> 403
    await testDb()
      .prepare(
        "UPDATE sessions SET last_reauthenticated_at = '2000-01-01T00:00:00.000Z' WHERE revoked_at IS NULL",
      )
      .run();
    const prepNoAuth = await setup.client.request('/auth/recovery/regenerate/prepare', {
      method: 'POST',
      json: {},
    });
    expect(prepNoAuth.status).toBe(403);

    await reauthWith(setup.client, setup.authenticator);
    const prep = await setup.client.request('/auth/recovery/regenerate/prepare', {
      method: 'POST',
      json: {},
    });
    expect(prep.status).toBe(200);
    const prepBody = await bodyOf<{ data: { rotationId: string; recoveryCodes: string[] } }>(prep);
    expect(prepBody.data.recoveryCodes).toHaveLength(10);

    const statusPending = await bodyOf<{ data: { hasPendingRotation: boolean } }>(
      await setup.client.request('/auth/recovery/status'),
    );
    expect(statusPending.data.hasPendingRotation).toBe(true);

    // confirmação sem saved=true deve falhar
    const badConfirm = await setup.client.request('/auth/recovery/regenerate/confirm', {
      method: 'POST',
      json: { rotationId: prepBody.data.rotationId, saved: false },
    });
    expect(badConfirm.status).toBe(400);

    const confirm = await setup.client.request('/auth/recovery/regenerate/confirm', {
      method: 'POST',
      json: { rotationId: prepBody.data.rotationId, saved: true },
    });
    expect(confirm.status).toBe(200);

    const status2 = await bodyOf<{ data: { unusedCodes: number; hasPendingRotation: boolean } }>(
      await setup.client.request('/auth/recovery/status'),
    );
    expect(status2.data.unusedCodes).toBe(10);
    expect(status2.data.hasPendingRotation).toBe(false);

    // código antigo não funciona
    const oldCode = await setup.client.request('/auth/recovery/verify', {
      method: 'POST',
      json: { code: setup.recoveryCodes[0] },
    });
    expect(oldCode.status).toBe(401);

    // novo código funciona
    const newCode = await setup.client.request('/auth/recovery/verify', {
      method: 'POST',
      json: { code: prepBody.data.recoveryCodes[0] },
    });
    expect(newCode.status).toBe(200);
  });

  it('cancelar regeneração preserva códigos antigos', async () => {
    const setup = await performSetup();
    await reauthWith(setup.client, setup.authenticator);
    const prep = await setup.client.request('/auth/recovery/regenerate/prepare', {
      method: 'POST',
      json: {},
    });
    const prepBody = await bodyOf<{ data: { rotationId: string; recoveryCodes: string[] } }>(prep);

    const cancel = await setup.client.request('/auth/recovery/regenerate/cancel', {
      method: 'POST',
      json: { rotationId: prepBody.data.rotationId },
    });
    expect(cancel.status).toBe(200);

    const oldCode = await setup.client.request('/auth/recovery/verify', {
      method: 'POST',
      json: { code: setup.recoveryCodes[0] },
    });
    expect(oldCode.status).toBe(200);
  });

  it('rejeita reauth com credencial de outro usuário/sessão inválida', async () => {
    const setup = await performSetup();
    const other = await VirtualAuthenticator.create({ rpId: RP_ID, origin: ORIGIN });
    // não registrada, deve falhar
    const optionsResponse = await setup.client.request('/auth/reauth/options', {
      method: 'POST',
      json: {},
    });
    const optionsBody = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsResponse);
    // autenticação com credencial desconhecida
    const credential = await other.createAuthenticationResponse(optionsBody.data.options);
    const verify = await setup.client.request('/auth/reauth/verify', {
      method: 'POST',
      json: { challengeId: optionsBody.data.challengeId, credential },
    });
    expect([401, 403]).toContain(verify.status);
  });
});
