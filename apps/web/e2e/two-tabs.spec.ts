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

test.describe('duas abas na mesma sessão', () => {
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
});
