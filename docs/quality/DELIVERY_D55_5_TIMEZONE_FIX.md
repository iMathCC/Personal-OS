# DELIVERY D55.5 — Correção timezone inválido em Configurações

## Contexto

- **Branch**: `fix/d55-5-timezone-settings`
- **Base**: merge commit D55.5 `1353ef825e5b78131d0dab2aee52bc55c6b11f45` (`main`)
- **Escopo**: corrigir crash de `/configuracoes` por timezone IANA inválido persistido; preservar D1 local de teste D55.5.
- **Sem deploy/merge/migrations remotas/alteração de produção**.

## Diagnóstico e causa-raiz

- **Sintoma**: Edge em `/configuracoes` renderizava por ~0,5s e ficava preta. Console: `Uncaught RangeError: Invalid time zone specified: America/São_Paulo`.
- **Valor persistido**: D1 local de teste (`/tmp/opencode/browser-env/.wrangler`) contém usuário `01a2295e-c382-75d5-8baf-670d0253ab82` com `timezone="America/São_Paulo"` (com acento, inválido IANA). A passkey/sessões/códigos de recuperação permanecem presentes.
- **Origem do valor inválido**: `setupVerifyRequestSchema` (`packages/shared/src/auth.ts`) aceitava `timezone` como `z.string().min(1).max(64)` sem validação IANA; `AuthService.setupVerify` (`apps/api/src/modules/auth/service.ts`) persistia o valor recebido sem `assertIanaTimezone`. O valor com acento chegou ao setup (input do cliente/ambiente) e foi aceito/persistido.
- **Por que chegou ao `Intl.DateTimeFormat`**: `SettingsPage.detailLabel` formatava datas com `new Intl.DateTimeFormat('pt-BR', { timeZone: timezone })` usando diretamente `account.user.timezone` persistido. Ao renderizar, o construtor lançou `RangeError`, derrubando a renderização da página.
- **Mensagens secundárias**: `runtime.lastError: The message port closed before a response was received` e `SSL certificate error occurred when fetching the script` foram observadas no relatório; não reproduzidas como causa-raiz do crash de timezone. Não foram mascaradas; se afetarem o fluxo, investigar separadamente durante retomada física.

## Correção implementada

1. **Validação IANA canônica no runtime** (`packages/shared/src/timezone.ts`): `isValidIanaTimezone` usa `Intl.DateTimeFormat(..., { timeZone })` para validar suporte real; `ianaTimezoneSchema` (Zod) rejeita valores inválidos com erro compreensível. Exportado por `packages/shared/src/index.ts`.
2. **Contratos** (`packages/shared/src/auth.ts`): `setupVerifyRequestSchema.timezone` passou a usar `ianaTimezoneSchema`; adicionado `profileUpdateRequestSchema` com `timezone: ianaTimezoneSchema`.
3. **API/serviço**: `AuthService.setupVerify` valida defensivamente com `assertIanaTimezone` antes de persistir. Novo `AuthService.updateProfile` valida IANA, atualiza usuário com auditoria (`entityType=user`, `action=update`, before/after timezone) e retorna usuário atualizado. Nova rota `PATCH /auth/profile` (`authRequired`, CSRF via mutate, parseBody com Zod).
4. **DB**: `updateUserTimezoneStatement` em `packages/db/src/repositories/auth.ts`.
5. **Web API**: `authApi.updateProfile({ timezone })` via `mutate(..., 'PATCH')`.
6. **UI resiliente** (`apps/web/src/features/settings/SettingsPage.tsx`): `detailLabel` usa `safeTimezone` (fallback `UTC` apenas para formatação, sem persistir conversão silenciosa); página detecta timezone inválido, exibe alerta com valor atual e exemplo `America/Sao_Paulo`; campo editável + botão "Salvar fuso horário" chama `PATCH /auth/profile`; ao salvar, atualiza conta via `onAccountRefresh`. Estado de draft sincroniza por mudança de prop sem setState-in-effect.
7. **Hardening relacionado**: `ObservationsPage` usa timezone seguro ao formatar/interpretar datas para evitar crash semelhante com perfil legado inválido.
8. **Não feito**: não houve substituição global de acentos; não houve conversão silenciosa de valor desconhecido para fuso arbitrário persistido; `America/Sao_Paulo` e fusos IANA válidos continuam aceitos.

## Testes executados

Ambiente: Node `v22.22.0` (`/tmp/node-v22.22.0-linux-x64/bin`), clone `/tmp/opencode/d55-5-physical-cross-device`.

| Comando | Resultado |
|---|---|
| `npm run typecheck` | PASS |
| `npm run lint` | PASS |
| `npm run format:check` | PASS |
| `npm run test -w @personal-os/shared` | PASS (1 file, 2 tests) |
| `npm run test -w @personal-os/web -- --run test/settings-timezone.test.tsx test/format.test.ts` | PASS (2 files, 4 tests) |
| `npm run test -w @personal-os/web` | PASS (10 files, 46 tests) |
| `npm run build` | PASS (warning de chunk grande preexistente) |

Testes de regressão adicionados:
- `packages/shared/test/timezone.test.ts`: aceita IANA válido (`America/Sao_Paulo`, `UTC`); rejeita acentuado/inválido (`America/São_Paulo`).
- `apps/web/test/settings-timezone.test.tsx`: renderiza SettingsPage sem crash com timezone inválido persistido; exibe alerta e valor canônico sugerido.

## Preservação do ambiente físico

- **Preservado**: `/tmp/opencode/browser-env/.wrangler` (D1 local), conta de teste, passkey, sessões, códigos de recuperação, certs/chaves/config local, estado do navegador.
- **Não executado**: `prepare-browser-env.mjs --reset`, apagar `.wrangler`, recriar conta, remover passkeys, limpar armazenamento do navegador, alterações em produção.
- **Verificação D1 após correção/build/restart**: usuário `01a2295e-c382-75d5-8baf-670d0253ab82` ainda presente com `timezone="America/São_Paulo"`.
- **Wrangler local**: reiniciado com bundle atualizado, mesmo comando/config; PID `302725`, log `/tmp/d55-5-wrangler.log`, `Ready on https://localhost:8788`, `/api/v1/health` => `{"status":"ok","db":"ok",...}`.

## Limitações / pendências

- D55.5 física **não concluída**: falta confirmação do usuário no Edge após correção (abrir `/configuracoes`, corrigir timezone, confirmar passkey presente, executar fluxo cross-device).
- WebKit não executado.
- Aviso de chunk > 500kB no build web preexistente.
- `runtime.lastError`/SSL script warning reportados anteriormente não foram reproduzidos aqui; investigar apenas se impactarem o app.

## Retomada da validação física (Edge, mesma base D1 local)

1. Confirmar Wrangler ativo: `curl -sk https://localhost:8788/api/v1/health` deve retornar `db":"ok"`. Se necessário, reiniciar com:
   ```bash
   cd /tmp/opencode/browser-env && PATH=/tmp/node-v22.22.0-linux-x64/bin:$PATH \
   node /tmp/opencode/d55-5-physical-cross-device/node_modules/wrangler/bin/wrangler.js dev \
   --config /tmp/opencode/browser-env/wrangler.browser.toml --port 8788 --local \
   --local-protocol https --https-key-path /tmp/opencode/browser-env/localhost.key \
   --https-cert-path /tmp/opencode/browser-env/localhost.crt
   ```
2. No Edge, abrir `https://localhost:8788/configuracoes` (mesmo perfil/estado, sem limpar storage).
3. Confirmar que a página renderiza (sem tela preta). Deve aparecer alerta de fuso inválido para `America/São_Paulo`.
4. No campo "Corrigir fuso horário IANA", informar `America/Sao_Paulo` e clicar "Salvar fuso horário". Confirmar mensagem de sucesso e que o valor exibido ficou válido.
5. Confirmar que a passkey cadastrada continua listada e que sessões ativas aparecem.
6. Prosseguir com o roteiro cross-device D55.5 conforme `docs/quality/DELIVERY_D55_5.md`, sem reset de D1, sem alterar produção.
7. Reportar resultado físico explícito (sucesso/falha/bloqueio) com evidências redigidas.

## Checkpoint

- **Branch**: `fix/d55-5-timezone-settings`
- **Commit local**: `6d7c1dc1fae6e8e6964a8d5fc5a38020cd85667f`
- **SHA remoto**: `6d7c1dc1fae6e8e6964a8d5fc5a38020cd85667f` (igual ao local)
- **PR**: criar em https://github.com/iMathCC/Personal-OS/pull/new/fix/d55-5-timezone-settings (não aberto automaticamente: `gh` indisponível no ambiente; não fazer merge/deploy)
