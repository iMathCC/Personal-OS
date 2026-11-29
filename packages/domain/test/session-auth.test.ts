import { describe, expect, it } from 'vitest';
import { hasRecentAuth, RECENT_AUTH_WINDOW_MS } from '../src/session';

describe('hasRecentAuth', () => {
  it('retorna false quando nunca reautenticado', () => {
    expect(hasRecentAuth(null, Date.now())).toBe(false);
  });

  it('retorna true dentro da janela e false fora dela', () => {
    const now = Date.parse('2026-11-29T12:00:00.000Z');
    expect(hasRecentAuth('2026-11-29T11:55:00.000Z', now)).toBe(true);
    expect(hasRecentAuth('2026-11-29T11:50:00.000Z', now)).toBe(false);
    expect(hasRecentAuth(new Date(now - RECENT_AUTH_WINDOW_MS + 1).toISOString(), now)).toBe(true);
  });
});
