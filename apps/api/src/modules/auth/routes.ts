import { forbidden } from '@personal-os/domain';
import {
  loginOptionsRequestSchema,
  loginVerifyRequestSchema,
  passkeyAddOptionsRequestSchema,
  passkeyAddVerifyRequestSchema,
  passkeyRenameRequestSchema,
  profileUpdateRequestSchema,
  reauthOptionsRequestSchema,
  reauthVerifyRequestSchema,
  recoveryRegenerateCancelRequestSchema,
  recoveryRegenerateConfirmRequestSchema,
  recoveryRegeneratePrepareRequestSchema,
  recoveryRegisterOptionsRequestSchema,
  recoveryRegisterVerifyRequestSchema,
  recoveryVerifyRequestSchema,
  setupOptionsRequestSchema,
  setupVerifyRequestSchema,
} from '@personal-os/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { authRequired } from '../../middleware/csrf';
import { jsonOk, parseBody } from './http';
import {
  clearSessionCookie,
  constantTimeEqual,
  csrfCookie,
  isSetupTokenUsable,
  sessionCookie,
} from './security';
import { AuthService, type RequestContext } from './service';

function serviceContext(c: Parameters<typeof jsonOk>[0]): RequestContext {
  return {
    db: c.get('db'),
    env: c.env,
    requestId: c.get('requestId'),
    ipHash: c.get('ipHash'),
    userAgent: c.get('userAgent'),
    posVid: c.get('posVid'),
    session: c.get('session'),
    sessionTokenHash: c.get('sessionTokenHash'),
    csrfToken: c.get('csrfToken'),
  };
}

function service(c: Parameters<typeof jsonOk>[0]): AuthService {
  return new AuthService(serviceContext(c));
}

/** Bootstrap de uma única conta: segredo fora do corpo e comparação constante. */
function requireSetupToken(c: Parameters<typeof jsonOk>[0]): void {
  if (!isSetupTokenUsable(c.env.SETUP_TOKEN)) {
    throw forbidden('Setup indisponível: segredo não configurado.');
  }
  const provided = c.req.header('X-Setup-Token') ?? '';
  if (!constantTimeEqual(provided, c.env.SETUP_TOKEN)) {
    throw forbidden('Token de setup inválido.');
  }
}

function applyAuthCookies(
  c: Parameters<typeof jsonOk>[0],
  sessionToken: string,
  csrfToken: string,
): void {
  c.header('Set-Cookie', sessionCookie(sessionToken), { append: true });
  c.header('Set-Cookie', csrfCookie(csrfToken), { append: true });
}

export const authRoutes = new Hono<AppEnv>();

authRoutes.get('/csrf', async (c) => {
  const result = await service(c).csrf();
  c.header('Set-Cookie', csrfCookie(result.csrfToken), { append: true });
  return jsonOk(c, result);
});

authRoutes.post('/setup/options', async (c) => {
  requireSetupToken(c);
  parseBody(c, setupOptionsRequestSchema);
  return jsonOk(c, await service(c).setupOptions());
});

authRoutes.post('/setup/verify', async (c) => {
  requireSetupToken(c);
  const input = parseBody(c, setupVerifyRequestSchema);
  const result = await service(c).setupVerify(input);
  applyAuthCookies(c, result.sessionToken, result.csrfToken);
  return jsonOk(
    c,
    {
      user: result.user,
      session: result.session,
      recoveryCodes: result.recoveryCodes,
    },
    201,
  );
});

authRoutes.post('/login/options', async (c) => {
  parseBody(c, loginOptionsRequestSchema);
  return jsonOk(c, await service(c).loginOptions());
});

authRoutes.post('/login/verify', async (c) => {
  const input = parseBody(c, loginVerifyRequestSchema);
  const result = await service(c).loginVerify(input);
  applyAuthCookies(c, result.sessionToken, result.csrfToken);
  return jsonOk(c, { user: result.user, session: result.session });
});

authRoutes.post('/logout', authRequired, async (c) => {
  await service(c).logout();
  c.header('Set-Cookie', clearSessionCookie(), { append: true });
  return jsonOk(c, { loggedOut: true });
});

authRoutes.post('/logout-all', authRequired, async (c) => {
  await service(c).logoutAll();
  c.header('Set-Cookie', clearSessionCookie(), { append: true });
  return jsonOk(c, { loggedOut: true });
});

authRoutes.post('/recovery/verify', async (c) => {
  const input = parseBody(c, recoveryVerifyRequestSchema);
  return jsonOk(c, await service(c).recoveryVerify(input));
});

authRoutes.post('/recovery/register/options', async (c) => {
  const input = parseBody(c, recoveryRegisterOptionsRequestSchema);
  return jsonOk(c, await service(c).recoveryRegisterOptions(input));
});

authRoutes.post('/recovery/register/verify', async (c) => {
  const input = parseBody(c, recoveryRegisterVerifyRequestSchema);
  return jsonOk(c, await service(c).recoveryRegisterVerify(input));
});

authRoutes.get('/me', authRequired, async (c) => {
  const result = await service(c).me();
  await service(c).touchSession();
  return jsonOk(c, result);
});

authRoutes.patch('/profile', authRequired, async (c) => {
  const input = parseBody(c, profileUpdateRequestSchema);
  const result = await service(c).updateProfile(input);
  await service(c).touchSession();
  return jsonOk(c, result);
});

authRoutes.get('/sessions', authRequired, async (c) => {
  const result = await service(c).sessions();
  await service(c).touchSession();
  return jsonOk(c, result);
});

authRoutes.delete('/sessions/:id', authRequired, async (c) => {
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) {
    throw forbidden('Identificador de sessão inválido.');
  }
  await service(c).revokeSession(id);
  return jsonOk(c, { revoked: true });
});

authRoutes.post('/reauth/options', authRequired, async (c) => {
  parseBody(c, reauthOptionsRequestSchema);
  return jsonOk(c, await service(c).reauthOptions());
});

authRoutes.post('/reauth/verify', authRequired, async (c) => {
  const input = parseBody(c, reauthVerifyRequestSchema);
  return jsonOk(c, await service(c).reauthVerify(input));
});

authRoutes.get('/passkeys', authRequired, async (c) => {
  const result = await service(c).listPasskeysForUser();
  await service(c).touchSession();
  return jsonOk(c, result);
});

authRoutes.post('/passkeys/add/options', authRequired, async (c) => {
  parseBody(c, passkeyAddOptionsRequestSchema);
  return jsonOk(c, await service(c).passkeyAddOptions());
});

authRoutes.post('/passkeys/add/verify', authRequired, async (c) => {
  const input = parseBody(c, passkeyAddVerifyRequestSchema);
  return jsonOk(c, await service(c).passkeyAddVerify(input), 201);
});

authRoutes.patch('/passkeys/:id', authRequired, async (c) => {
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{8,256}$/.test(id)) {
    throw forbidden('Identificador de passkey inválido.');
  }
  const input = parseBody(c, passkeyRenameRequestSchema);
  await service(c).passkeyRename(id, input.name);
  return jsonOk(c, { renamed: true });
});

authRoutes.delete('/passkeys/:id', authRequired, async (c) => {
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{8,256}$/.test(id)) {
    throw forbidden('Identificador de passkey inválido.');
  }
  await service(c).passkeyRemove(id);
  return jsonOk(c, { removed: true });
});

authRoutes.get('/recovery/status', authRequired, async (c) => {
  return jsonOk(c, await service(c).recoveryStatus());
});

authRoutes.post('/recovery/regenerate/prepare', authRequired, async (c) => {
  parseBody(c, recoveryRegeneratePrepareRequestSchema);
  return jsonOk(c, await service(c).recoveryRegeneratePrepare());
});

authRoutes.post('/recovery/regenerate/confirm', authRequired, async (c) => {
  const input = parseBody(c, recoveryRegenerateConfirmRequestSchema);
  return jsonOk(c, await service(c).recoveryRegenerateConfirm(input));
});

authRoutes.post('/recovery/regenerate/cancel', authRequired, async (c) => {
  const input = parseBody(c, recoveryRegenerateCancelRequestSchema);
  return jsonOk(c, await service(c).recoveryRegenerateCancel(input));
});
