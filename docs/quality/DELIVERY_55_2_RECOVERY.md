# Entrega D55.2 — Recuperação resiliente de autenticação (reconstrução controlada)

- **Data:** 2026-11-29
- **Base:** `644c38eca7ab637a3e9015a22c9f0ef06a555215` (`main`, GitHub iMathCC/Personal-OS)
- **Branch:** `delivery/d55-2-rebuild`
- **Clone isolado:** `/tmp/opencode/d55-2-rebuild`
- **Status:** reconstrução local concluída; **sem push remoto**; **sem deploy/migration remota**

## 1. Contexto e governança

Os SHAs históricos `d03a8d1` e `882d23b` não foram localizados em backups Git verificáveis nem no GitHub. Esta entrega é uma **reconstrução controlada** a partir de `644c38e`, com novos SHAs e novo relatório. Não há equivalência alegada com RCs perdidos.

Restrições respeitadas: sem alterações no worktree principal, sem produção/D1 remoto/Workers/secrets/DNS/RP_ID/ORIGIN, sem contas/passkeys/recovery reais, sem deploy, sem migration remota, sem push remoto.

## 2. Escopo implementado

- **Login discoverable:** `POST /auth/login/options` não envia `allowCredentials`; verificação aceita credencial discoverable resolvida pelo `userHandle`/credencial registrada.
- **Gestão de passkeys:** listagem (`GET /auth/passkeys`), adição (`/auth/passkeys/add/options|verify`), renomeação (`PATCH /auth/passkeys/:id`), remoção (`DELETE /auth/passkeys/:id`).
- **Reautenticação recente:** `POST /auth/reauth/options|verify` marca `sessions.last_reauthenticated_at`; ações sensíveis exigem janela recente (10 min, domínio `RECENT_AUTH_WINDOW_MS`).
- **Status/estrutura de recovery:** `GET /auth/recovery/status` expõe totais/usados/disponíveis e rotação pendente.
- **Regeneração segura de recovery:** prepare/confirm/cancel (`/auth/recovery/regenerate/*`) com rotação pendente, expiração, confirmação explícita `saved=true`, cancelamento preservando códigos antigos e confirmação atômica que substitui códigos.
- **Bloqueio da última passkey:** remoção rejeitada com `409` quando só existe 1 passkey e não há códigos de recuperação não usados.
- **UX cross-device:** AuthScreen informa que passkey pode ser usada neste dispositivo ou, quando o navegador oferecer, em outro dispositivo/celular; fluxo discoverable suporta seleção pelo navegador/autenticador.

## 3. Arquivos principais alterados

- `apps/api/src/modules/auth/routes.ts` — novas rotas reauth/passkeys/recovery.
- `apps/api/src/modules/auth/service.ts` — lógica D55.2, guards, auditoria atômica.
- `packages/db/src/schema/auth.ts` — `sessions.last_reauthenticated_at`, challenge purposes `passkey_add|reauth`, tabela `recovery_code_rotations`.
- `packages/db/src/schema/operations.ts` — ações de auditoria D55.2.
- `packages/db/src/repositories/auth.ts` — helpers de reauth/passkeys/recovery rotation.
- `packages/shared/src/auth.ts` — contratos Zod/DTOs.
- `packages/domain/src/auth-state.ts` — purposes ampliados.
- `packages/domain/src/session.ts` — `RECENT_AUTH_WINDOW_MS` e `hasRecentAuth`.
- `apps/web/src/lib/api.ts` — cliente API para novos endpoints.
- `apps/web/src/app/AuthScreen.tsx` — hint cross-device/discoverable.
- `apps/web/src/features/settings/SettingsPage.tsx` — gestão de passkeys, reauth, recovery status/regeneração.
- `apps/api/migrations/0014_black_thunderbolts.sql` — migration Drizzle gerada.
- `apps/api/test/db/helpers.ts` — inclui migração 0014 no schema de testes.
- `apps/api/test/auth/helpers.ts`, `apps/api/test/auth/auth.integration.test.ts` — helpers e testes D55.2.
- `packages/domain/test/session-auth.test.ts` — teste de janela de reauth.

## 4. Testes executados

Ambiente: Node 20.18.1 baixado localmente em `/tmp/node-v20.18.1-linux-x64` para contornar Node 18.19.1 do sistema; dependências instaladas com `npm ci` no clone.

| Comando | Resultado |
|---|---|
| `npm run typecheck` (workspace) | PASS |
| `npm run lint` | PASS |
| `npm run format:check` | PASS após `prettier --write` nos arquivos tocados/gerados |
| `npm run test -w @personal-os/domain` | PASS (3 files, 36 tests) |
| `npm run test -w @personal-os/api -- test/auth/auth.integration.test.ts` | PASS (1 file, 8 tests) |

## 5. Auditoria de segurança

- Ações sensíveis (add/rename/remove passkey, prepare/confirm/cancel recovery regeneration) exigem sessão autenticada + CSRF + reautenticação recente.
- Remoção da última passkey bloqueada sem recovery codes não usados.
- Regeneração de recovery usa rotação pendente com expiração, confirmação explícita `saved=true`, cancelamento seguro e substituição atômica de códigos.
- Índice parcial único impede múltiplas rotações pendentes por usuário; guards/auditoria atômica usados em caminhos críticos.
- Auditoria estendida com ações `passkey_rename`, `passkey_remove`, `recovery_regenerate_prepare/confirm/cancel`.
- Nenhum secret/token/código de recuperação real usado; testes usam autenticadores virtuais descartáveis.

## 6. Limitações e riscos

- **E2E web/playwright não executado** neste ambiente (sem setup de browser/env aqui); suíte `apps/web/e2e/auth.spec.ts` não foi atualizada para os novos fluxos de gestão.
- **Validação física cross-device/QR/celular** não realizada (proibida fora do escopo). UX foi preparada para discoverable/hints, mas precisa validação real em D55.x posterior.
- **Testes completos do monorepo/CI** não executados integralmente por tempo/custo de execução; typecheck/lint/domain/auth API passaram.
- **Concorrência:** cobertura parcial por guards/índices atômicos e testes negativos; não houve teste de carga concorrente dedicado.
- **Migração:** 0014 inclui rebuild de tabelas SQLite (`auth_challenges`, `audit_log`) padrão Drizzle; revisar em staging antes de aplicar remotamente.
- **Regeneração recovery:** códigos antigos permanecem válidos até confirmação; isso é intencional para evitar lockout, mas deve ser comunicado na UX.

## 7. Próximo passo recomendado

1. Revisar este diff e o relatório.
2. Autorizar execução adicional desejada (ex.: suíte API/web completa, e2e com browser env descartável).
3. Após aprovação explícita: push da branch `delivery/d55-2-rebuild` para origin e abertura de PR. **Não fazer merge/deploy/migration remota sem autorização específica.**
