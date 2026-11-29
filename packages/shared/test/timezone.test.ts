import { describe, expect, it } from 'vitest';
import { isValidIanaTimezone, ianaTimezoneSchema } from '../src/timezone';

describe('ianaTimezoneSchema', () => {
  it('aceita identificadores IANA válidos', () => {
    expect(isValidIanaTimezone('America/Sao_Paulo')).toBe(true);
    expect(isValidIanaTimezone('UTC')).toBe(true);
    expect(ianaTimezoneSchema.parse('America/Sao_Paulo')).toBe('America/Sao_Paulo');
  });

  it('rejeita identificador com acento ou inválido', () => {
    expect(isValidIanaTimezone('America/São_Paulo')).toBe(false);
    expect(isValidIanaTimezone('Fuso/Que/Nao/Existe')).toBe(false);
    expect(() => ianaTimezoneSchema.parse('America/São_Paulo')).toThrow();
  });
});
