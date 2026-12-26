import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  authApi,
  clearPrivateCaches,
  financeBudgetsApi,
  lifeApi,
  setCsrfToken,
  subscribeToUnauthorized,
  tasksApi,
} from '@/lib/api';

interface Call {
  url: string;
  init: RequestInit;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let calls: Call[];
let respond: (call: Call) => Response;

beforeEach(() => {
  calls = [];
  setCsrfToken(null);
  respond = (call) =>
    call.url.endsWith('/auth/csrf')
      ? json({ data: { csrfToken: 'csrf-1' }, meta: {} })
      : json({ data: [], meta: { hasMore: false } });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const header = (call: Call | undefined, name: string): string | undefined =>
  (call?.init.headers as Record<string, string> | undefined)?.[name];

describe('cliente HTTP: requisições', () => {
  it('leituras enviam cookies, não enviam CSRF e usam o prefixo /api/v1', async () => {
    await tasksApi.list({});
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.startsWith('/api/v1/tasks')).toBe(true);
    expect(calls[0]?.init.credentials).toBe('include');
    expect(calls[0]?.init.method).toBe('GET');
    expect(header(calls[0], 'X-CSRF-Token')).toBeUndefined();
  });

  it('mutações buscam o CSRF uma vez, enviam no cabeçalho e reutilizam o token', async () => {
    respond = (call) =>
      call.url.endsWith('/auth/csrf')
        ? json({ data: { csrfToken: 'csrf-1' }, meta: {} })
        : json({ data: { id: 'x' }, meta: {} });
    await authApi.setupOptions('token-de-setup');
    await authApi.setupOptions('token-de-setup');
    const csrfCalls = calls.filter((call) => call.url.endsWith('/auth/csrf'));
    expect(csrfCalls).toHaveLength(1);
    const mutations = calls.filter((call) => call.init.method === 'POST');
    expect(mutations).toHaveLength(2);
    for (const mutation of mutations) {
      expect(header(mutation, 'X-CSRF-Token')).toBe('csrf-1');
      expect(header(mutation, 'X-Setup-Token')).toBe('token-de-setup');
      expect(mutation.init.credentials).toBe('include');
    }
  });

  it('encerrar caches privados descarta o token CSRF em memória', async () => {
    respond = (call) =>
      call.url.endsWith('/auth/csrf')
        ? json({ data: { csrfToken: 'csrf-1' }, meta: {} })
        : json({ data: {}, meta: {} });
    await authApi.setupOptions('t');
    await clearPrivateCaches();
    await authApi.setupOptions('t');
    expect(calls.filter((call) => call.url.endsWith('/auth/csrf'))).toHaveLength(2);
  });

  it('arquivar envia DELETE com JSON, CSRF, chave de idempotência e versão (servidor exige JSON)', async () => {
    respond = (call) =>
      call.url.endsWith('/auth/csrf')
        ? json({ data: { csrfToken: 'csrf-1' }, meta: {} })
        : json({ data: { id: 'tx' }, meta: {} });
    await lifeApi.archive('finance_transactions', 'tx 1', 'idem-1', 4);
    const call = calls.find((item) => item.init.method === 'DELETE');
    expect(call?.url).toBe('/api/v1/life/finance/transactions/tx%201');
    expect(header(call, 'Content-Type')).toBe('application/json');
    expect(header(call, 'X-CSRF-Token')).toBe('csrf-1');
    expect(header(call, 'Idempotency-Key')).toBe('idem-1');
    expect(header(call, 'If-Match')).toBe('4');
    expect(call?.init.body).toBe('{}');
  });

  it('orçamento: PUT com versão só quando atualiza um orçamento existente', async () => {
    respond = (call) =>
      call.url.endsWith('/auth/csrf')
        ? json({ data: { csrfToken: 'csrf-1' }, meta: {} })
        : json({ data: {}, meta: {} });
    await financeBudgetsApi.save('cat', { month: '2026-12', limitCents: 100 }, 'k1');
    await financeBudgetsApi.save('cat', { month: '2026-12', limitCents: 200 }, 'k2', 3);
    const puts = calls.filter((item) => item.init.method === 'PUT');
    expect(puts).toHaveLength(2);
    expect(header(puts[0], 'If-Match')).toBeUndefined();
    expect(header(puts[1], 'If-Match')).toBe('3');
    expect(puts[1]?.init.body).toBe('{"month":"2026-12","limitCents":200}');
  });

  it('paginação preserva cursor e sinaliza truncamento', async () => {
    respond = () =>
      json({ data: [{ id: 'a' }], meta: { hasMore: true, nextCursor: 'c1', truncated: true } });
    const page = await tasksApi.list({});
    expect(page).toEqual({
      items: [{ id: 'a' }],
      hasMore: true,
      nextCursor: 'c1',
      truncated: true,
    });
  });
});

describe('cliente HTTP: erros e sessão', () => {
  it('mapeia o corpo de erro para ApiError e tolera corpo que não é JSON', async () => {
    respond = () => json({ error: { code: 'CONFLICT', message: 'Versão desatualizada.' } }, 409);
    await expect(tasksApi.list({})).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: 'Versão desatualizada.',
    });
    respond = () => new Response('<html>erro</html>', { status: 502 });
    const error = await tasksApi.list({}).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502, code: 'UNKNOWN' });
  });

  it('401 em rota protegida avisa a sessão; em fluxo público de login não', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToUnauthorized(listener);
    respond = () => json({ error: { code: 'UNAUTHENTICATED', message: 'x' } }, 401);
    await expect(tasksApi.list({})).rejects.toBeInstanceOf(ApiError);
    expect(listener).toHaveBeenCalledTimes(1);

    respond = (call) =>
      call.url.endsWith('/auth/csrf')
        ? json({ data: { csrfToken: 'csrf-1' }, meta: {} })
        : json({ error: { code: 'UNAUTHENTICATED', message: 'x' } }, 401);
    await expect(authApi.loginOptions()).rejects.toBeInstanceOf(ApiError);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('403 e 500 em rota protegida não encerram a sessão local', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToUnauthorized(listener);
    for (const status of [403, 500]) {
      respond = () => json({ error: { code: 'X', message: 'x' } }, status);
      await expect(tasksApi.list({})).rejects.toBeInstanceOf(ApiError);
    }
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('cancelar o ouvinte impede novos avisos', async () => {
    const listener = vi.fn();
    subscribeToUnauthorized(listener)();
    respond = () => json({ error: { code: 'UNAUTHENTICATED', message: 'x' } }, 401);
    await tasksApi.list({}).catch(() => undefined);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('cliente HTTP: token CSRF vencido', () => {
  const isCsrf = (call: Call) => call.url.endsWith('/auth/csrf');
  const mutations = () => calls.filter((call) => !isCsrf(call));
  const csrfError = () =>
    json({ error: { code: 'CSRF_TOKEN_INVALID', message: 'Token CSRF inválido.' } }, 403);
  const budget = () =>
    financeBudgetsApi.save('cat', { month: '2026-12', limitCents: 100 }, 'chave-1', 3);

  /** O servidor só aceita `csrf-2`; a aba começa com o token antigo. */
  const acceptOnlyNewToken = (call: Call) =>
    isCsrf(call)
      ? json({ data: { csrfToken: 'csrf-2' }, meta: {} })
      : header(call, 'X-CSRF-Token') === 'csrf-2'
        ? json({ data: { id: 'x' }, meta: {} })
        : csrfError();

  beforeEach(() => setCsrfToken('csrf-1'));

  it('busca um token novo e repete uma vez, com o mesmo corpo e a mesma chave', async () => {
    respond = acceptOnlyNewToken;
    await expect(budget()).resolves.toEqual({ id: 'x' });
    expect(calls.map(isCsrf)).toEqual([false, true, false]);
    const [first, second] = mutations();
    expect(header(first, 'X-CSRF-Token')).toBe('csrf-1');
    expect(header(second, 'X-CSRF-Token')).toBe('csrf-2');
    expect(second?.url).toBe(first?.url);
    expect(second?.init.method).toBe('PUT');
    expect(second?.init.body).toBe('{"month":"2026-12","limitCents":100}');
    expect(second?.init.body).toBe(first?.init.body);
    expect(header(second, 'Idempotency-Key')).toBe('chave-1');
    expect(header(second, 'If-Match')).toBe('3');

    // O token novo fica guardado: a próxima gravação não repete nada.
    await budget();
    expect(calls).toHaveLength(4);
  });

  it('vale também para DELETE', async () => {
    respond = acceptOnlyNewToken;
    await lifeApi.archive('finance_transactions', 'tx', 'chave-2', 4);
    expect(mutations().map((call) => call.init.method)).toEqual(['DELETE', 'DELETE']);
    expect(header(mutations()[1], 'Idempotency-Key')).toBe('chave-2');
  });

  it('não entra em laço quando o token novo também é recusado', async () => {
    respond = (call) =>
      isCsrf(call) ? json({ data: { csrfToken: 'csrf-2' }, meta: {} }) : csrfError();
    await expect(budget()).rejects.toMatchObject({ status: 403, code: 'CSRF_TOKEN_INVALID' });
    expect(calls.map(isCsrf)).toEqual([false, true, false]);
  });

  it.each([
    [403, 'FORBIDDEN'],
    [401, 'UNAUTHENTICATED'],
    [409, 'CONFLICT'],
    [500, 'INTERNAL_ERROR'],
  ])('não repete %i %s', async (status, code) => {
    respond = () => json({ error: { code, message: 'x' } }, status);
    await expect(budget()).rejects.toMatchObject({ status, code });
    expect(calls).toHaveLength(1);
  });

  it('não repete quando a rede falha', async () => {
    respond = () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(budget()).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(1);
  });
});
