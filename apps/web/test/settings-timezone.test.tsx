import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/features/auth/use-sessions', () => ({
  useSessions: () => ({
    state: { status: 'ready', sessions: [] },
    reload: vi.fn(),
    revoke: vi.fn(),
  }),
}));

vi.mock('@/lib/api', () => ({
  ApiError: class ApiError extends Error {
    status = 500;
    code = 'ERROR';
  },
  authApi: {
    passkeys: vi.fn(async () => []),
    recoveryStatus: vi.fn(async () => ({
      totalCodes: 10,
      unusedCodes: 10,
      usedCodes: 0,
      hasPendingRotation: false,
      pendingRotationExpiresAt: null,
    })),
  },
}));

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}));

import { SettingsPage } from '@/features/settings/SettingsPage';

describe('SettingsPage - fuso horário inválido', () => {
  it('renderiza sem crash quando timezone persistido é inválido', () => {
    const html = renderToStaticMarkup(
      <SettingsPage
        account={{
          user: {
            id: 'u1',
            displayName: 'Teste',
            timezone: 'America/São_Paulo',
            locale: 'pt-BR',
            currency: 'BRL',
            setupCompletedAt: '2026-11-29T00:00:00.000Z',
          },
          counts: { passkeys: 1, activeSessions: 1 },
        }}
        onSignOut={async () => undefined}
        onAccountRefresh={() => undefined}
      />,
    );

    expect(html).toContain('Configurações');
    expect(html).toContain('America/São_Paulo');
    expect(html).toContain('Fuso horário inválido');
    expect(html).toContain('America/Sao_Paulo');
  });
});
