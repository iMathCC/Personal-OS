import { z } from 'zod';

/** Verifica suporte real do runtime a um identificador IANA de fuso horário. */
export function isValidIanaTimezone(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export const IANA_TIMEZONE_ERROR = 'Fuso horário IANA inválido.';

/** Identificador IANA canônico (ex.: America/Sao_Paulo), validado pelo runtime. */
export const ianaTimezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidIanaTimezone, IANA_TIMEZONE_ERROR);
