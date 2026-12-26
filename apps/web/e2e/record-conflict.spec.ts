import { expect, test } from '@playwright/test';
import {
  d1Json,
  enableVirtualAuthenticator,
  resetIsolatedBrowserEnv,
  setupAccountThroughUi,
} from './helpers/browser-env';

const records = (kind: string) =>
  d1Json<{ data: string; status: string; version: number }>(
    `SELECT data, status, version FROM personal_records WHERE kind = '${kind}'`,
  ).map((row) => ({ ...row, data: JSON.parse(row.data) as Record<string, unknown> }));

test.describe('registro pessoal editado em duas abas', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Autenticador virtual WebAuthn via CDP existe apenas no Chromium.',
  );

  test('quem está desatualizado é avisado, não perde o que digitou e pode salvar de novo', async ({
    page: tabA,
    context,
  }) => {
    test.setTimeout(240_000);
    await resetIsolatedBrowserEnv();
    await enableVirtualAuthenticator(context, tabA);
    await setupAccountThroughUi(tabA);
    const tabB = await context.newPage();

    // Carreira: a aba A abre o formulário e a aba B salva antes dela.
    await tabA.goto('/carreira');
    await tabA.getByRole('button', { name: 'Nova oportunidade' }).click();
    const formA = tabA.getByRole('form', { name: 'Oportunidade' });
    await formA.getByLabel('Empresa').fill('Acme');
    await formA.getByLabel('Cargo').fill('Original');
    await formA.getByRole('button', { name: 'Salvar oportunidade' }).click();
    await tabA.getByRole('button', { name: 'Editar' }).click();
    await formA.getByLabel('Cargo').fill('Digitado na A');

    await tabB.goto('/carreira');
    await tabB.getByRole('button', { name: 'Editar' }).click();
    const formB = tabB.getByRole('form', { name: 'Oportunidade' });
    await formB.getByLabel('Cargo').fill('Salvo na B');
    await formB.getByRole('button', { name: 'Salvar oportunidade' }).click();
    await expect(tabB.getByRole('listitem').filter({ hasText: 'Salvo na B' })).toBeVisible();

    await formA.getByRole('button', { name: 'Salvar oportunidade' }).click();
    await expect(formA.getByRole('alert')).toContainText('mudou em outra aba');
    await expect(formA.getByLabel('Cargo')).toHaveValue('Digitado na A');
    await expect(tabA.getByRole('listitem').filter({ hasText: 'Salvo na B' })).toBeVisible();
    expect(records('opportunity')).toMatchObject([{ version: 2, data: { role: 'Salvo na B' } }]);

    // Remover com a versão antiga (a aba B ainda mostra a dela) também é recusado.
    await formA.getByRole('button', { name: 'Salvar oportunidade' }).click();
    await expect(tabA.getByRole('listitem').filter({ hasText: 'Digitado na A' })).toBeVisible();
    tabB.once('dialog', (dialog) => void dialog.accept());
    await tabB.getByRole('button', { name: 'Remover' }).click();
    await expect(tabB.getByRole('alert')).toContainText('não foi removida');
    await expect(tabB.getByRole('listitem').filter({ hasText: 'Digitado na A' })).toBeVisible();
    expect(records('opportunity')).toMatchObject([
      { version: 3, status: 'active', data: { role: 'Digitado na A' } },
    ]);

    // Leitura: as duas abas partem da mesma meta.
    const goal = (page: typeof tabA) =>
      page.getByRole('region', { name: 'Meta semanal de leitura' });
    const save = async (page: typeof tabA, pages: string) => {
      await goal(page).getByLabel('Páginas por semana').fill(pages);
      await goal(page).getByRole('button', { name: 'Salvar meta' }).click();
    };
    await tabA.goto('/leitura');
    await save(tabA, '100');
    await expect(goal(tabA)).toContainText('0 de 100 páginas');
    await tabB.goto('/leitura');
    await expect(goal(tabB)).toContainText('0 de 100 páginas');
    await save(tabB, '200');
    await expect(goal(tabB)).toContainText('0 de 200 páginas');

    await save(tabA, '300');
    await expect(tabA.getByRole('alert')).toContainText('A meta mudou em outra aba');
    await expect(tabA.getByRole('alert')).toContainText('200 páginas');
    await expect(goal(tabA).getByLabel('Páginas por semana')).toHaveValue('300');
    expect(records('reading_goal')).toMatchObject([{ version: 2, data: { pagesPerWeek: 200 } }]);

    await goal(tabA).getByRole('button', { name: 'Salvar meta' }).click();
    await expect(goal(tabA)).toContainText('0 de 300 páginas');
  });
});
