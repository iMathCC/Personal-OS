import { expect, test, type Page } from '@playwright/test';
import {
  d1Json,
  enableVirtualAuthenticator,
  resetIsolatedBrowserEnv,
  setupAccountThroughUi,
} from './helpers/browser-env';

/** Salva uma tarefa pela captura rápida e devolve o status da API. */
async function captureTask(page: Page, title: string): Promise<number> {
  const form = page.getByRole('form', { name: 'Registrar tarefa rápida' });
  await form.getByLabel('Título da tarefa').fill(title);
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === '/api/v1/tasks',
    ),
    form.locator('button[type="submit"]').click(),
  ]);
  return response.status();
}

test.describe('duas abas', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Autenticador virtual WebAuthn via CDP existe apenas no Chromium.',
  );

  test('a aba A salva sem recarregar depois que a aba B abre e salva', async ({
    page: tabA,
    context,
  }) => {
    test.setTimeout(240_000);
    await resetIsolatedBrowserEnv();
    await enableVirtualAuthenticator(context, tabA);
    await setupAccountThroughUi(tabA);
    await tabA.goto('/');
    expect(await captureTask(tabA, 'Aba A, antes')).toBe(201);

    // A aba só pede o token CSRF na primeira gravação: abrir a B não basta.
    const tabB = await context.newPage();
    await tabB.goto('/');
    expect(await captureTask(tabB, 'Aba B')).toBe(201);

    expect(await captureTask(tabA, 'Aba A, depois')).toBe(201);

    const saved = d1Json<{ title: string }>('SELECT title FROM tasks ORDER BY title');
    expect(saved.map((task) => task.title)).toEqual(['Aba A, antes', 'Aba A, depois', 'Aba B']);
  });

  test('a aba A salva depois de sair e entrar de novo na aba B', async ({
    page: tabB,
    context,
  }) => {
    test.setTimeout(240_000);
    await resetIsolatedBrowserEnv();
    // O autenticador virtual pertence à página que faz a cerimônia: por isso a B é a primeira.
    await enableVirtualAuthenticator(context, tabB);
    await setupAccountThroughUi(tabB);

    // A aba A grava uma vez, para guardar em memória o token da primeira sessão.
    const tabA = await context.newPage();
    await tabA.goto('/');
    expect(await captureTask(tabA, 'Antes de sair')).toBe(201);

    await tabB.bringToFront();
    await tabB.goto('/configuracoes');
    await tabB.getByRole('button', { name: 'Sair desta sessão' }).click();
    await tabB.getByRole('button', { name: 'Entrar com passkey' }).click();
    await expect(tabB.getByRole('button', { name: 'Encerrar sessão' })).toBeVisible();

    const attempts: { status: number; key: string | undefined; body: string | null }[] = [];
    tabA.on('response', (response) => {
      const request = response.request();
      if (request.method() !== 'POST' || !request.url().endsWith('/api/v1/tasks')) return;
      attempts.push({
        status: response.status(),
        key: request.headers()['idempotency-key'],
        body: request.postData(),
      });
    });
    await tabA.bringToFront();
    const form = tabA.getByRole('form', { name: 'Registrar tarefa rápida' });
    await form.getByLabel('Título da tarefa').fill('Depois de entrar de novo');
    await form.locator('button[type="submit"]').click();

    // A primeira tentativa é recusada pelo token antigo; a segunda, idêntica, grava.
    await expect.poll(() => attempts.map((attempt) => attempt.status)).toEqual([403, 201]);
    expect(attempts[0]?.key).toBeTruthy();
    expect(attempts[1]?.key).toBe(attempts[0]?.key);
    expect(attempts[1]?.body).toBe(attempts[0]?.body);

    const saved = d1Json<{ title: string }>('SELECT title FROM tasks ORDER BY title');
    expect(saved.map((task) => task.title)).toEqual(['Antes de sair', 'Depois de entrar de novo']);
  });
});
