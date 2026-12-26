import { systemClock, unauthenticated, validationError } from '@personal-os/domain';
import {
  personalRecordParamsSchema,
  personalRecordsQuerySchema,
  savePersonalRecordRequestSchema,
} from '@personal-os/shared';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { authRequired } from '../../middleware/csrf';
import { jsonOk, parseBody } from '../auth/http';
import type { IdempotentResult } from '../operations/idempotency';
import {
  archivePersonalRecord,
  listPersonalRecords,
  savePersonalRecord,
  type PersonalRecordContext,
  type MutatingRequest,
} from './service';

type AppContext = Context<AppEnv>;

export const personalRecordRoutes = new Hono<AppEnv>();
personalRecordRoutes.use('*', authRequired);

function context(c: AppContext): PersonalRecordContext {
  const session = c.get('session');
  if (session === null) throw unauthenticated();
  return {
    db: c.get('db'),
    requestId: c.get('requestId'),
    subject: session.userId,
    ipHash: c.get('ipHash') ?? null,
    now: systemClock.now().toISOString(),
  };
}

function mutating(c: AppContext): MutatingRequest {
  const url = new URL(c.req.raw.url);
  return {
    clientKey: c.req.header('Idempotency-Key') ?? '',
    method: c.req.method,
    path: url.pathname,
    query: url.search,
    rawBody: c.get('rawBody') ?? '',
  };
}

function ifMatchVersion(c: AppContext): number | undefined {
  const raw = c.req.header('If-Match');
  if (raw === undefined) return undefined;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(raw.trim());
  if (match === null) throw validationError('If-Match inválido.');
  return Number(match[1]);
}

function idempotentResponse(c: AppContext, result: IdempotentResult): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Request-Id': c.get('requestId'),
    'Cache-Control': 'no-store',
  };
  if (result.replayed) headers['Idempotent-Replayed'] = 'true';
  return new Response(result.bodyJson, { status: result.status, headers });
}

function params(c: AppContext) {
  const parsed = personalRecordParamsSchema.safeParse({
    kind: c.req.param('kind'),
    key: c.req.param('key'),
  });
  if (!parsed.success) throw validationError('Parâmetros inválidos.');
  return parsed.data;
}

personalRecordRoutes.get('/', async (c) => {
  const parsed = personalRecordsQuerySchema.safeParse(c.req.query());
  if (!parsed.success) throw validationError('Parâmetros de consulta inválidos.');
  return jsonOk(c, await listPersonalRecords(context(c), parsed.data.kind));
});

personalRecordRoutes.put('/:kind/:key', async (c) => {
  const { kind, key } = params(c);
  const input = parseBody(c, savePersonalRecordRequestSchema);
  return idempotentResponse(
    c,
    await savePersonalRecord(context(c), mutating(c), kind, key, input.data, ifMatchVersion(c)),
  );
});

personalRecordRoutes.delete('/:kind/:key', async (c) => {
  const { kind, key } = params(c);
  return idempotentResponse(
    c,
    await archivePersonalRecord(context(c), mutating(c), kind, key, ifMatchVersion(c)),
  );
});
