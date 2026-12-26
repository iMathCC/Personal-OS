import { beforeEach, describe, expect, it } from 'vitest';
import {
  bodyOf,
  loginWith,
  newClient,
  performSetup,
  resetAuthDatabase,
  type Client,
} from './helpers';

const CSRF_COOKIE = 'pos_csrf';

beforeEach(async () => {
  await resetAuthDatabase();
});

/** `GET /auth/csrf` como o navegador faz: envia o cookie atual e guarda o devolvido. */
async function fetchCsrf(client: Client): Promise<string> {
  const response = await client.request('/auth/csrf');
  expect(response.status).toBe(200);
  const token = (await bodyOf<{ data: { csrfToken: string } }>(response)).data.csrfToken;
  // O corpo e o cookie precisam concordar: a mutação compara os dois.
  expect(client.cookies[CSRF_COOKIE]).toBe(token);
  return token;
}

/** Mutação autenticada qualquer; `null` omite o cabeçalho. */
function mutate(client: Client, token: string | null): Promise<Response> {
  return client.request('/auth/reauth/options', {
    method: 'POST',
    json: {},
    skipCsrf: true,
    headers: token === null ? {} : { 'X-CSRF-Token': token },
  });
}

function withOtherChar(value: string, index: number): string {
  const replacement = value[index] === 'a' ? 'b' : 'a';
  return value.slice(0, index) + replacement + value.slice(index + 1);
}

function tamperSignature(token: string): string {
  return withOtherChar(token, token.length - 1);
}

function tamperNonce(token: string): string {
  return withOtherChar(token, 0);
}

/** Com `stale` no cookie, a rota deve emitir outro token, e ele deve funcionar. */
async function expectReplaced(client: Client, stale: string): Promise<void> {
  client.cookies[CSRF_COOKIE] = stale;
  const issued = await fetchCsrf(client);
  expect(issued).not.toBe(stale);
  expect((await mutate(client, issued)).status).toBe(200);
}

describe('GET /auth/csrf com duas abas na mesma sessão', () => {
  it('devolve o mesmo token nas duas chamadas, e ele funciona', async () => {
    const { client } = await performSetup();
    const first = await fetchCsrf(client);
    const second = await fetchCsrf(client);

    expect(second).toBe(first);
    expect((await mutate(client, second)).status).toBe(200);
  });

  it('a primeira aba continua salvando depois que a segunda pede o token', async () => {
    const { client } = await performSetup();
    const firstTab = await fetchCsrf(client);
    await fetchCsrf(client);

    expect((await mutate(client, firstTab)).status).toBe(200);
  });
});

describe('GET /auth/csrf não reaproveita token que não vale para a sessão', () => {
  it.each([
    ['com a assinatura adulterada', tamperSignature],
    ['com o nonce adulterado', tamperNonce],
    ['sem assinatura', (token: string) => token.slice(0, token.indexOf('.'))],
  ])('emite um novo quando o cookie está %s', async (_label, tamper) => {
    const { client } = await performSetup();
    await expectReplaced(client, tamper(await fetchCsrf(client)));
  });

  it('emite um novo quando o cookie é de outra sessão do mesmo usuário', async () => {
    const { client, authenticator } = await performSetup();
    const other = await newClient('203.0.113.60');
    expect((await loginWith(other, authenticator)).status).toBe(200);

    await expectReplaced(client, await fetchCsrf(other));
  });

  it('emite um novo quando o cookie é o anônimo de antes do login', async () => {
    const { authenticator } = await performSetup();
    const client = await newClient('203.0.113.61');
    const anonymous = client.csrf;
    expect((await loginWith(client, authenticator)).status).toBe(200);

    await expectReplaced(client, anonymous);
  });
});

async function expectCsrfError(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(await bodyOf(response)).toMatchObject({
    error: { code: 'CSRF_TOKEN_INVALID', message: 'Token CSRF inválido.' },
  });
}

describe('mutação com CSRF ausente ou inválido', () => {
  it('dá 403 sem o cabeçalho', async () => {
    const { client } = await performSetup();
    await fetchCsrf(client);
    await expectCsrfError(await mutate(client, null));
  });

  it('dá 403 sem o cookie', async () => {
    const { client } = await performSetup();
    const token = await fetchCsrf(client);
    delete client.cookies[CSRF_COOKIE];
    await expectCsrfError(await mutate(client, token));
  });

  it('dá 403 quando só o cabeçalho está adulterado', async () => {
    const { client } = await performSetup();
    const token = await fetchCsrf(client);
    await expectCsrfError(await mutate(client, tamperSignature(token)));
  });

  // Cookie e cabeçalho iguais não bastam: a assinatura e a sessão também contam.
  it('dá 403 quando cookie e cabeçalho trazem o mesmo token adulterado', async () => {
    const { client } = await performSetup();
    const forged = tamperSignature(await fetchCsrf(client));
    client.cookies[CSRF_COOKIE] = forged;
    await expectCsrfError(await mutate(client, forged));
  });

  it('dá 403 quando cookie e cabeçalho trazem o token de outra sessão', async () => {
    const { client, authenticator } = await performSetup();
    const other = await newClient('203.0.113.62');
    expect((await loginWith(other, authenticator)).status).toBe(200);
    const foreign = await fetchCsrf(other);
    client.cookies[CSRF_COOKIE] = foreign;
    await expectCsrfError(await mutate(client, foreign));
  });

  // O cliente só repete a requisição com este código; os outros 403 não podem usá-lo.
  it.each([
    ['origem errada', { Origin: 'https://evil.example' }, 'Origem não permitida.'],
    ['Content-Type errado', { 'Content-Type': 'text/plain' }, 'Content-Type inválido.'],
  ])('%s continua FORBIDDEN, mesmo com token inválido', async (_label, headers, message) => {
    const { client } = await performSetup();
    for (const token of [await fetchCsrf(client), 'invalido']) {
      const response = await client.request('/auth/reauth/options', {
        method: 'POST',
        json: {},
        skipCsrf: true,
        headers: { ...headers, 'X-CSRF-Token': token },
      });
      expect(response.status).toBe(403);
      expect(await bodyOf(response)).toMatchObject({ error: { code: 'FORBIDDEN', message } });
    }
  });
});
