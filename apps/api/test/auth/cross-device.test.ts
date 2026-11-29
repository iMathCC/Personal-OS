import { env } from 'cloudflare:workers';
import { describe, expect, it, beforeEach } from 'vitest';
import { app } from '../../src/app';
import { applyCurrentSchema, resetDatabase, testDb } from '../db/helpers';
import { VirtualAuthenticator } from '../spike/virtual-authenticator';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';

const ORIGIN = 'https://personal-os.test';
const RP_ID = 'personal-os.test';
const SETUP_TOKEN = 'local-setup-token';

interface ApiClient {
  cookies: Record<string, string>;
  csrf: string;
  request(
    path: string,
    init?: RequestInit & { json?: unknown; skipCsrf?: boolean },
  ): Promise<Response>;
  refreshCsrf(): Promise<void>;
}

function mergeCookies(target: Record<string, string>, response: Response): void {
  for (const entry of response.headers.getSetCookie?.() ?? []) {
    const pair = entry.split(';')[0] ?? '';
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (!value) delete target[name];
    else target[name] = value;
  }
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function newClient(ip = '203.0.113.77'): Promise<ApiClient> {
  const cookies: Record<string, string> = {};
  const client: ApiClient = {
    cookies,
    csrf: '',
    async request(path, init = {}) {
      const { json, headers: customHeaders, skipCsrf, ...rest } = init;
      const headers = new Headers(customHeaders);
      headers.set('Accept', 'application/json');
      headers.set('Origin', ORIGIN);
      headers.set('CF-Connecting-IP', ip);
      headers.set('User-Agent', 'Mozilla/5.0 (D55.3 cross-device test)');
      if (Object.keys(cookies).length > 0) headers.set('Cookie', cookieHeader(cookies));
      const isMutation =
        rest.method !== undefined && rest.method !== 'GET' && rest.method !== 'HEAD';
      if (isMutation) {
        if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
        if (!skipCsrf && !headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', client.csrf);
      }
      const response = await app.request(
        `https://personal-os.test/api/v1${path}`,
        { ...rest, headers, body: json === undefined ? rest.body : JSON.stringify(json) },
        { ...env, DB: testDb() },
      );
      mergeCookies(cookies, response);
      return response;
    },
    async refreshCsrf() {
      const res = await client.request('/auth/csrf');
      const body = (await res.json()) as { data: { csrfToken: string } };
      client.csrf = body.data.csrfToken;
    },
  };
  await client.refreshCsrf();
  return client;
}

async function bodyOf<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function setupAccount() {
  const client = await newClient('203.0.113.10');
  const authenticator = await VirtualAuthenticator.create({ rpId: RP_ID, origin: ORIGIN });
  const optionsRes = await client.request('/auth/setup/options', {
    method: 'POST',
    json: {},
    headers: { 'X-Setup-Token': SETUP_TOKEN },
  });
  expect(optionsRes.status).toBe(200);
  const optionsBody = await bodyOf<{
    data: { challengeId: string; options: PublicKeyCredentialCreationOptionsJSON };
  }>(optionsRes);
  const credential = await authenticator.createRegistrationResponse(optionsBody.data.options);
  const verifyRes = await client.request('/auth/setup/verify', {
    method: 'POST',
    json: {
      challengeId: optionsBody.data.challengeId,
      credential,
      displayName: 'D55.3 Cross Device',
      timezone: 'America/Sao_Paulo',
      passkeyName: 'Passkey A',
    },
    headers: { 'X-Setup-Token': SETUP_TOKEN },
  });
  expect(verifyRes.ok).toBe(true);
  await client.refreshCsrf();
  return { client, authenticator };
}

describe('D55.3 cross-device / challenge semantics', () => {
  beforeEach(async () => {
    await resetDatabase();
    await applyCurrentSchema();
  });

  it('gera desafio de login e valida apenas com resposta criptográfica válida', async () => {
    const { authenticator } = await setupAccount();
    const deviceA = await newClient('203.0.113.20');
    const optionsRes = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    expect(optionsRes.status).toBe(200);
    const optionsBody = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsRes);
    expect(optionsBody.data.challengeId).toBeTruthy();
    expect(optionsBody.data.options.challenge).toBeTruthy();

    const credential: AuthenticationResponseJSON = await authenticator.createAuthenticationResponse(
      optionsBody.data.options,
    );
    // tamper signature-bearing payload by changing clientDataJSON challenge is not possible cleanly;
    // mutate rawId to invalidate
    const bad = {
      ...credential,
      rawId: credential.rawId.replace(/^./, credential.rawId[0] === 'A' ? 'B' : 'A'),
    };
    const badRes = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: optionsBody.data.challengeId, credential: bad },
    });
    expect(badRes.status).toBeGreaterThanOrEqual(400);

    // A fresh challenge is needed because invalid verify may consume/handle challenge; get new one
    const optionsRes2 = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    const optionsBody2 = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsRes2);
    const credential2 = await authenticator.createAuthenticationResponse(optionsBody2.data.options);
    const okRes = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: optionsBody2.data.challengeId, credential: credential2 },
    });
    expect(okRes.status).toBe(200);
  });

  it('rejeita reutilização de desafio/token (replay)', async () => {
    const { authenticator } = await setupAccount();
    const deviceA = await newClient('203.0.113.21');
    const optionsRes = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    const optionsBody = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsRes);
    const credential = await authenticator.createAuthenticationResponse(optionsBody.data.options);
    const first = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: optionsBody.data.challengeId, credential },
    });
    expect(first.status).toBe(200);

    const replay = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: optionsBody.data.challengeId, credential },
    });
    expect(replay.status).toBeGreaterThanOrEqual(400);
  });

  it('rejeita desafio expirado', async () => {
    const { authenticator } = await setupAccount();
    const deviceA = await newClient('203.0.113.22');
    const optionsRes = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    const optionsBody = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsRes);
    const credential = await authenticator.createAuthenticationResponse(optionsBody.data.options);
    const db = testDb();
    await db
      .prepare(
        `UPDATE auth_challenges SET created_at = '2000-01-01T00:00:00.000Z', expires_at = '2000-01-01T00:05:00.000Z' WHERE id = ?`,
      )
      .bind(optionsBody.data.challengeId)
      .run();
    const res = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: optionsBody.data.challengeId, credential },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('rejeita desafio inválido/desconhecido e não associa sessão', async () => {
    const { authenticator } = await setupAccount();
    const deviceA = await newClient('203.0.113.23');
    const optionsRes = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    const optionsBody = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsRes);
    const credential = await authenticator.createAuthenticationResponse(optionsBody.data.options);
    const res = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: '00000000-0000-0000-0000-000000000000', credential },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(deviceA.cookies['__Host-pos_session']).toBeFalsy();
  });

  it('não conclui autenticação sem validação criptográfica do autenticador (cancelamento/ausência)', async () => {
    const { client } = await setupAccount();
    // client is authenticated from setup; create a fresh device that only requests options
    const deviceA = await newClient('203.0.113.24');
    const optionsRes = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    expect(optionsRes.status).toBe(200);
    // no verify call - simulates user cancel/timeout before ceremony completion
    const accountRes = await deviceA.request('/auth/me');
    expect(accountRes.status).toBe(401);
    // original session unaffected
    const accountOk = await client.request('/auth/me');
    expect(accountOk.status).toBe(200);
  });

  it('associação segura: desafio de um iniciador não autentica outro contexto sem verificação', async () => {
    const { authenticator } = await setupAccount();
    const deviceA = await newClient('203.0.113.25');
    const deviceB = await newClient('203.0.113.26');
    const optionsRes = await deviceA.request('/auth/login/options', { method: 'POST', json: {} });
    const optionsBody = await bodyOf<{
      data: { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };
    }>(optionsRes);
    // device B has no session and did not complete verification
    const bAccount = await deviceB.request('/auth/me');
    expect(bAccount.status).toBe(401);
    // Complete on device A; device B still unauthenticated
    const credential = await authenticator.createAuthenticationResponse(optionsBody.data.options);
    const ok = await deviceA.request('/auth/login/verify', {
      method: 'POST',
      json: { challengeId: optionsBody.data.challengeId, credential },
    });
    expect(ok.status).toBe(200);
    const bAccountAfter = await deviceB.request('/auth/me');
    expect(bAccountAfter.status).toBe(401);
  });
});
