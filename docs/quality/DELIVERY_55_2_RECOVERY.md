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
- `apps/api/src/modules/auth/service.ts` — lógica D55.2, guards, auditoria atômica; correção de guard de prepare de recovery para não bloquear rotações futuras (proteção por índice parcial único).
- `packages/db/src/schema/auth.ts` — `sessions.last_reauthenticated_at`, challenge purposes `passkey_add|reauth`, tabela `recovery_code_rotations`.
- `packages/db/src/schema/operations.ts` — ações de auditoria D55.2.
- `packages/db/src/repositories/auth.ts` — helpers de reauth/passkeys/recovery rotation.
- `packages/shared/src/auth.ts` — contratos Zod/DTOs.
- `packages/domain/src/auth-state.ts` — purposes ampliados.
- `packages/domain/src/session.ts` — `RECENT_AUTH_WINDOW_MS` e `hasRecentAuth`.
- `apps/web/src/lib/api.ts` — cliente API para novos endpoints.
- `apps/web/src/app/AuthScreen.tsx` — hint cross-device/discoverable.
- `apps/web/src/features/settings/SettingsPage.tsx` — gestão de passkeys, reauth, recovery status/regeneração.
- `apps/api/migrations/0014_black_thunderbolts.sql` — migration Drizzle; revisão complementar adicionou recriação de triggers append-only de `audit_log` após rebuild.
- `apps/api/test/db/helpers.ts` — inclui migração 0014 no schema de testes.
- `apps/api/test/auth/helpers.ts`, `apps/api/test/auth/auth.integration.test.ts` — helpers e testes D55.2.
- `apps/api/test/auth/concurrency.test.ts` — testes adicionais de concorrência/recovery/reauth expirada.
- `apps/api/test/auth/rate-limit-central.test.ts`, `apps/api/test/db/query-budget.test.ts`, `apps/api/test/observations/observations-api.test.ts`, `apps/api/test/studies/studies.test.ts` — alinhamento para `applyCurrentSchema()` por dependência de auth no schema 0014.
- `packages/domain/test/session-auth.test.ts` — teste de janela de reauth.
- `docs/API_CONTRACTS.md` — contratos atualizados para D55.2.

## 4. Revisão complementar (pré-push)

### 4.1 Correções aplicadas

- **Migration 0014 / audit append-only:** a migration reconstrói `audit_log`; foi adicionada recriação explícita dos triggers `audit_log_no_update`, `audit_log_no_delete`, `audit_log_no_replace` após o rebuild. Sem isso, o append-only seria perdido no upgrade.
- **Suite API completa 503:** falhas em `observations-api` e `studies` ocorreram porque os testes aplicavam schema < 0014 e o auth D55.2 depende de colunas/tabelas da 0014. Testes foram atualizados para `applyCurrentSchema()` onde fazem setup de auth.
- **Guard de rotação de recovery:** `recovery-rotation:${userId}` era permanente e bloquearia rotações futuras; removido. A proteção de concorrência permanece pelo índice parcial único `idx_recovery_code_rotations_pending_user` + atomicidade D1 batch/guards por rotação.

### 4.2 Testes e verificações executados

Ambiente: Node 20.18.1 portátil em `/tmp/node-v20.18.1-linux-x64`; `npm ci` no clone.

| Comando / verificação | Resultado | Evidência |
|---|---|---|
| `npm run typecheck` | PASS | workspace typecheck limpo |
| `npm run lint` | PASS | eslint limpo |
| `npm run format:check` | PASS | prettier limpo |
| `npm run build` | PASS | build web/api concluído |
| `npm audit --audit-level=high` | PASS | exit 0; 8 moderate (glob/minimatch/workbox chain), 0 high/critical reportados |
| `npm run test -w @personal-os/domain` | PASS | 3 files, 36 tests |
| `npm run test -w @personal-os/web` | PASS | 9 files, 45 tests |
| `npm run test -w @personal-os/api` | PASS | 27 files, 139 tests |
| `npm run test -w @personal-os/api -- test/auth/auth.integration.test.ts` | PASS | 1 file, 8 tests |
| `npm run test -w @personal-os/api -- test/auth/concurrency.test.ts` | PASS | 1 file, 11 tests (inclui novos casos recovery) |
| `npm run test:integration` | NOT TESTED | script existe, mas não executado separadamente; cobertura de integração API foi exercida por `npm run test -w @personal-os/api` (suíte inclui integração). |
| `npm run test:e2e` / Playwright auth | NOT TESTED | infraestrutura Playwright existe (`playwright.config.ts`), mas execução E2E descartável não foi rodada neste ciclo para evitar dependência de browser/runtime e custo; não conta como PASS. |

### 4.3 Migration drill 0014 (local descartável)

Drill executado com `python3 sqlite3` em `/tmp/d55-mig-drill.sqlite` e `/tmp/d55-mig-drill-empty.sqlite` (SQLite local, engine compatível; wrangler D1 local não executado porque wrangler requer Node 22+ neste ambiente). Sem migration remota.

| Caso | Resultado |
|---|---|
| Upgrade 0000–0013 → 0014 com dados representativos | PASS |
| Preservação de contagens/relacionamentos (users/sessions/auth_challenges/passkeys/recovery_codes/audit_log/sources) | PASS |
| `PRAGMA foreign_key_check` | PASS (vazio) |
| `PRAGMA quick_check` / `integrity_check` | PASS (`ok`,`ok`) |
| Preservação/recriação de triggers append-only de `audit_log` | PASS (`audit_log_no_delete`, `audit_log_no_replace`, `audit_log_no_update`) |
| Segunda aplicação de 0014 | PASS quanto a não duplicação/corrupção; erro esperado de DDL não idempotente (`table recovery_code_rotations already exists`) sem mudança de contagens |
| Upgrade de banco vazio 0000–0014 | PASS |

### 4.4 Recovery e concorrência (cobertura adicionada)

Casos adicionados em `apps/api/test/auth/concurrency.test.ts`:

- Duas tentativas simultâneas de prepare: PASS (200/409, uma rotação pendente).
- Duas confirmações simultâneas: PASS (200/409, antigos invalidados uma vez, novo funciona).
- Confirmação após expiração: PASS (409; código antigo preservado).
- Cancelamento concorrente com confirmação: PASS (200/409; estado final consistente).
- Replay de confirmação: PASS (409).
- Falha durante confirmação atômica: **PARCIAL / NOT TESTED para injeção mid-batch real**. Coberto por caso observável (cancelamento antes da confirmação => 409, códigos antigos preservados) e por atomicidade D1 batch/`assertRowChangedStatement`; não foi possível injetar falha no meio do `db.batch()` via teste de integração.
- Preservação de códigos antigos em falhas: PASS (expiração/cancelamento/processamento).
- Invalidação dos antigos somente após confirmação bem-sucedida: PASS.
- Reautenticação expirada: PASS (403 em operação sensível).

## 5. Contratos e documentação

- `docs/API_CONTRACTS.md` atualizado com endpoints D55.2: reauth, passkeys list/add/rename/remove, recovery status, recovery regenerate prepare/confirm/cancel, login discoverable.
- Contratos Zod/DTOs/shared e cliente web foram mantidos alinhados às rotas.
- **Justificativa two-phase em D55.2:** a regeneração simples de recovery em uma fase foi considerada risco de lockout (usuário pode perder novos códigos antes de salvar). A rotação two-phase mantém códigos antigos válidos até confirmação explícita `saved=true`, com cancelamento e atomicidade, por isso foi incorporada no D55.2 reconstruído apesar do escopo histórico D55.4.

## 6. Auditoria de segurança

| Item | Status | Nota |
|---|---|---|
| CSRF / Origin | PASS | mutações seguem middleware existente; testes auth/security cobrem CSRF/Origin. |
| Cookies / sessão | PASS | `__Host-pos_session`, `pos_csrf`, SameSite/Secure/HttpOnly conforme contrato existente. |
| WebAuthn RP ID / Origin | PASS | verificação via `@simplewebauthn/server` com RP/Origin de env; falhas mapeadas como 401. |
| User Verification | PASS | `userVerification: 'required'` em registration/authentication/reauth. |
| Challenges single-use / TTL | PASS | `assertChallengeUsable` + consumo atômico/guards; TTL 10 min. |
| Reautenticação recente | PASS | `RECENT_AUTH_WINDOW_MS` 10 min; mutações sensíveis exigem reauth. |
| Rate limiting | PASS COM RESSALVA | endpoints novos cobertos por limites autenticados genéricos; sem limites específicos dedicados para reauth/passkey/recovery rotation. |
| Autorização por usuário | PASS | passkey/recovery/session ops vinculadas a `session.userId`; passkey rename/remove verificam ownership. |
| Replay | PASS | guards de uso único por challenge/token/rotation confirm/cancel; replay de confirm retorna 409. |
| Auditoria sem segredos | PASS | auditoria registra metadados/IDs/ações, não códigos/tokens/sessões em claro. |
| Atomicidade | PASS | operações críticas usam `atomicBatch`/D1 batch; confirmação de rotação substitui códigos atomicamente. |

## 7. Limitações e riscos residuais

- **E2E Playwright auth:** NOT TESTED neste ciclo.
- **`npm run test:integration` separado:** NOT TESTED como comando dedicado; integração coberta pela suíte API.
- **Rate limit específico:** reauth/passkey/recovery rotation usam limites genéricos autenticados (600 leituras / 300 escritas por min por usuário). Aceitável para D55.2, mas recomenda-se regra específica em hardening futuro.
- **Falha mid-batch real em D1:** não injetável no teste atual; atomicidade inferida por contrato D1 batch e testes de estados concorrentes observáveis.
- **Validação física cross-device/QR/celular:** não realizada (fora do escopo/ambiente).
- **Drill D1 local via wrangler:** não executado por requisito de Node 22+ do wrangler; drill SQLite local executado com checks equivalentes de engine.

## 8. Decisão

**APROVADO COM RESSALVAS PARA PUSH**.

Justificativa: implementação D55.2 reconstruída está funcional no clone, com correções de revisão (trigger append-only na 0014, compatibilidade de schema em testes, guard de rotação corrigido), contratos/docs atualizados, migration drill local passando, e suítes typecheck/lint/format/build/domain/web/API passando. Ressalvas: E2E Playwright não executado, `test:integration` dedicado não executado separadamente, drill feito em SQLite local (não wrangler D1 local por limitação de Node), e ausência de rate limit específico dedicado para novos endpoints sensíveis (cobertos por limite genérico autenticado). Sem evidência de bloqueio funcional ou de segurança crítica nos testes executados. Não executar push/merge/deploy/migration remota sem autorização explícita.
