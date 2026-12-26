# Plano de migração e verificação de produção — pilha D1/D2 (2026-12-21)

**Status: plano. Nada foi executado em produção.** Nenhum comando remoto de escrita, deploy, migration ou alteração de secrets foi feito. Cada porta (§7) exige autorização explícita do proprietário; a autorização de uma porta não vale para a seguinte.

## 1. Estado conhecido x desconhecido
| Item | Estado | Fonte |
|---|---|---|
| Worker publicado em `https://personal-os.imathscc.workers.dev` | **Responde** (`GET /api/v1/health` → 200, headers de segurança/HSTS presentes, 2026-12-21) | verificação pública somente leitura nesta sessão |
| Versão do código implantado | **Desconhecida** (`APP_VERSION` é constante `0.1.0`). Último deploy documentado: Delivery 8, versão `62f512ad…`, e "D55" segundo o `CLAUDE.md` | `free-deployment.md`, `CLAUDE.md` |
| Migrations aplicadas no D1 remoto | **Desconhecidas.** Documentado: `0000`–`0003` (Delivery 8). `origin/main` já contém `0004`–`0014` | `free-deployment.md`, `git ls-tree origin/main` |
| Secrets (`SETUP_TOKEN`, `CSRF_SECRET`, `IP_HASH_SALT`) | Documentados como configurados; **não verificados** | `free-deployment.md` |
| Conta e passkeys de produção | Existem (setup feito no deploy inicial); **não verificados**. São vinculadas ao `RP_ID` `personal-os.imathscc.workers.dev` | `free-deployment.md` |
| Plano Cloudflare Free | Confirmado pelo proprietário (Delivery 8) | `free-deployment.md` |

Regra: não declarar funcionalidade "em produção" sem prova (CLAUDE.md §8.4).

## 2. Verificação das branches e dos PRs
Estado verificado em 2026-12-21 (SHAs conferidos com `git ls-remote`; CI no GitHub Actions):

| PR | Branch (base → head) | CI | Testes de código no CI |
|---|---|---|---|
| #8 | `main` ← `reconciliation/d1-phase-2a-foundation-auth` | ❌ | format, lint, typecheck, testes, build ✅; **só "Auditoria de dependências" ❌** |
| #9–#13 | 2b1, 2b2, 2b3, 2b4, 2b5 (empilhados) | ❌ | idem |
| #14, #15, #16 | D2 F1 cockpit, F2 E2E, F3 validação física | ❌ | idem |
| #17 | F4 Google OIDC | ❌ | idem |
| #18, #19 | F5 exportação, F6 plano semanal | ❌ | idem |
| #20 | ambiente físico durável + resultados | ⏳/❌ | idem |
| #7 | dependências (sobre F4) | ✅ | **todas as etapas, incluindo auditoria** |

**Diagnóstico:** em todas as 15 execuções falhas, o **único** passo vermelho é `npm audit --audit-level=high` (último passo do `ci.yml`). Formatação, lint, typecheck, testes e build passam em Node 24 na própria nuvem. A causa são avisos de segurança publicados **depois** de 29/11 (último CI verde de `main`) contra `wrangler`, `miniflare`, `ws`, `@cloudflare/vitest-plugin` e `cross-spawn` (dependências de desenvolvimento; `npm audit --omit=dev` = 0). O PR #7 (wrangler 4.176.1, vitest-plugin 1.13.1, cross-spawn 7.1.2) passa a auditoria. `main` também falharia se o CI rodasse hoje.

**Consequência:** a pilha não é mesclável com CI verde enquanto a correção de dependências não estiver na base. #7 está no topo da pilha (sobre a F4), então não resolve as camadas de baixo.

### Opções para destravar (recomendação: A)
- **A — correção na base (recomendada).** PR novo a partir de `origin/main` com apenas as três atualizações de dependência (regenerar o lockfile sobre `main`), mesclado primeiro. Depois, em cada branch da pilha, `git merge origin/main` (commit de merge, sem reescrever histórico publicado; conflito de lockfile resolvido regenerando com `npm install`). CI verde por PR.
- **B — mesclar com CI vermelho** (override de administrador). Rápido, mas aceita falha de auditoria e esconde regressão futura. Não recomendado.
- **C — rebase da pilha.** Reescreve branches publicadas; exige força no push. Não recomendado (CLAUDE.md §8.3).
Depois de A, o #7 vira redundante (fechar ou reduzir). As 8 vulnerabilidades moderadas restantes (`drizzle-kit`, `vite-plugin-pwa` e transitivas, só build) não bloqueiam o CI (`--audit-level=high`).

## 3. Ordem de mesclagem (após A)
`main` ← deps (novo) → #8 → #9 → #10 → #11 → #12 → #13 → #14 → #15 → #16 → #18 → #19 → #20. **#17 (Google) e #7 ficam fora até a decisão do proprietário.** Mesclar #17 por último exige renumerar a migration `0015` de uma das duas fases (ver §4). Cada merge é decisão do proprietário.

## 4. Migrations: análise de risco
- `0000`–`0014` em `origin/main` são **idênticas byte a byte** às das branches (verificado por hash): a pilha não altera migrations já publicadas (imutabilidade respeitada). A pilha adiciona apenas **`0015_empty_mercury.sql`** (`weekly_plans`, `weekly_plan_items`, aditiva, 2 `CREATE TABLE`).
- **Conflito de numeração:** F4 também cria `0015`. Quem for mesclado depois renumera (nada aplicado em produção) e ajusta `applyCurrentSchema` nos testes.
- `0004`–`0013`: só `CREATE TABLE/INDEX` e 2 triggers (`0011`); sem `DROP`, `ALTER`, `UPDATE` ou `DELETE`. Risco baixo.
- **`0014_black_thunderbolts.sql` é a de maior risco (toca dados existentes):** recria `auth_challenges` e **`audit_log`** (`INSERT … SELECT` → `DROP TABLE` → `RENAME`), recria os 3 triggers de append-only e faz `ALTER TABLE sessions ADD last_reauthenticated_at`. Riscos: (a) novas restrições `CHECK` (lista de `action`, JSON válido, `ip_hash` de 64 caracteres) podem rejeitar linhas antigas e abortar a migration; (b) entre o `DROP` e a recriação dos triggers o `audit_log` fica sem proteção, mas dentro de uma única migration; (c) `PRAGMA foreign_keys` dentro de migration no D1 remoto só se confirma em G3. O Wrangler aplica cada arquivo atomicamente: **confirmado localmente** (§5, cenário 2).
- Efeito de `0014` nos dados existentes: `audit_log` preservado (cópia integral), sessões ativas preservadas (coluna nova nula), passkeys e recovery codes não são alteradas, mas sessões existentes não têm reautenticação recente (o usuário reautentica por passkey para operações sensíveis).
- Ordem segura: **migrations antes do código novo.** As tabelas novas são aditivas; o Worker antigo continua funcionando entre as duas etapas (verificar no ensaio que o código D8/D55 antigo funciona contra o esquema final).

## 5. Ensaio local de upgrade `0003 → 0015` — **executado em 2026-12-21: 35/35 verificações OK**
Script reproduzível: `node scripts/rehearse-migration-upgrade.mjs [--out relatorio.json]` (Node 24, Miniflare em diretório temporário, **dados 100% sintéticos**; nenhum recurso remoto).

**Cenário 1 — upgrade completo.** Parte do esquema documentado de produção (`0000`–`0003`), popula conta, passkey, 10 códigos de recuperação, token, 3 sessões, 2 challenges, 14 linhas de `audit_log` (as 13 ações antigas), curso e sessões de estudo, aplica `0004`–`0015` e verifica:
- **Dados preservados** (hash do conteúdo antes × depois, 12 tabelas): idênticos, inclusive `audit_log` (14 → 14) e `sessions` nas colunas antigas.
- `d1_migrations` 16/16; 13/13 triggers esperados; `quick_check` ok; `foreign_key_check` vazio; tabelas novas criadas.
- `audit_log` segue **append-only** (UPDATE, DELETE e REPLACE bloqueados); ações novas aceitas (`passkey_rename`) e ação inválida rejeitada; propósito `reauth` aceito; coluna `last_reauthenticated_at` nula nas sessões antigas; reaplicar é idempotente.

**Cenário 2 — falha no meio da `0014`.** Com uma colisão forçada (tabela `__new_audit_log` pré-existente), a `0014` falha e o **arquivo inteiro é revertido**: dados idênticos, `0014` não registrada, `recovery_code_rotations` (criada no início do arquivo) inexistente, `audit_log`/`auth_challenges` originais e triggers intactos.

**Análise complementar:** as `CHECK` novas de `audit_log`/`auth_challenges` são **superconjuntos** das antigas (todas as ações e propósitos antigos continuam válidos; `actor_type`, JSON e `ip_hash` inalterados). Logo, nenhuma linha válida no esquema de produção pode ser rejeitada pela `0014` — o risco (a) da §4 é, por construção, baixo.

**Limitações do ensaio (não provado):**
- Miniflare local ≈ D1, mas **não é** o D1 remoto; comportamento de `PRAGMA foreign_keys` e de transações em migrations no D1 real só se confirma em G3 (com backup e Time Travel).
- A falha foi **forçada por colisão de nome**, não por dado real inválido (que, pela análise acima, não deveria ocorrer).
- Dados sintéticos; produção pode ter formas de dado que não previmos (volume, valores de `ip_hash`, JSON antigo). G1 deve conferir contagens e `SELECT` de verificação contra as `CHECK` novas antes de G3.
- **Compatibilidade do Worker antigo (D8) com o esquema final não foi executada**; só analisada: colunas de `audit_log`/`auth_challenges` inalteradas, `sessions` ganha coluna anulável, tabelas novas são aditivas.

## 6. Verificação somente leitura de produção (requer autorização G1)
Executar com a configuração de produção (`apps/api/wrangler.production.toml`, gitignored) e **somente comandos de leitura**:
1. `wrangler whoami` e `wrangler d1 list` (conta, banco `personal-os`).
2. `wrangler d1 migrations list DB --remote` (quais migrations estão aplicadas).
3. `wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type IN ('table','trigger') ORDER BY 1"` e contagens de `users`, `passkeys`, `audit_log` (sem exibir conteúdo pessoal no relatório; apenas números).
4. `wrangler deployments list` / `versions list` (versão do código em produção e data).
5. `wrangler secret list` (apenas **nomes**; valores nunca).
6. `wrangler d1 time-travel info DB` (janela de restauração do plano Free).
7. Quotas no painel (requisições, leituras/escritas D1, CPU).
Saída: relatório com números e nomes, sem dados pessoais, sem secrets.

### 6.1 Resultado da verificação G1 (2026-12-21, somente leitura)
Executada com `wrangler` autenticado; apenas `SELECT`, `list`, `info`. Nenhum dado pessoal foi copiado; só números e nomes.
- **Migrations aplicadas em produção: `0000`–`0013`** (14 de 16). **Pendentes: `0014` e `0015`.** (A documentação anterior dizia `0000`–`0003`; estava desatualizada.)
- **Worker:** 3 deployments registrados; o mais recente em 2026-11-28 (`8cdcb523-c0cc-4dde-be16-9cacfdb0965c`). `GET /api/v1/health` → 200. O código implantado em cada versão não foi comparado com um commit.
- **Secrets (apenas nomes):** `CSRF_SECRET`, `IP_HASH_SALT`, `SETUP_TOKEN`.
- **Contagens:** users 1, passkeys 1, recovery_codes 10, sessions 4, audit_log 26.
- **Compatibilidade com a `0014`:** ações presentes em `audit_log`: create, login, logout, passkey_add, session_revoke, setup, update; `actor_type`: system, user; propósitos em `auth_challenges`: login, setup. Todos pertencem às listas antigas e, portanto, às novas (superconjuntos): **nenhuma linha real será rejeitada**.
- **13 triggers:** presentes os de audit_log (3), idempotency_key_reservations (3), operation_results (3), metric_observations (2), `sessions_active_limit`, `study_sessions_delete_once`.
- **Time Travel:** habilitado; bookmark atual obtido (não registrado aqui). A janela de retenção não foi confirmada por este comando.
- **Não verificado:** quotas no painel; `d1_migrations` além dos nomes; integridade fina dos dados reais.

### 6.2 Backup remoto (G2) e teste de restauração (2026-12-21)
- **Backup:** `node scripts/backup-d1.mjs --mode remote --allow-remote --pre-migration --config <wrangler.production.toml> --out <pasta fora do Git>`. Leitura apenas. 46 tabelas, 105 linhas, migrations 0000–0013. SHA-256 do `data.sql`: `82c70bf0c4e3a63d2f7a9d79fe43d8ad8e776f22ecb1454e57fb45314e33db4b` (repetir o backup deu o mesmo SHA). Local: `~/Projects/personal-os-preservation/prod-backup-20261221/` (**fora do repositório; contém dados privados; nunca versionar**).
- **Política do backup (já existente):** sessões, códigos e tokens de recuperação, challenges, chaves de idempotência e rate limits **não** entram no backup por serem credenciais/efêmeros. Passkeys (chave pública) e `audit_log` entram.
- **Restauração testada** em banco local vazio já no schema final (0000–0015): contagens idênticas, `audit_log` 26, passkeys 1, 0 violações de FK, 13/13 triggers, nenhuma tabela sensível restaurada, conteúdo reexportado igual (comparado como conjunto de linhas).
- **Ajustes nos scripts (necessários para produção em 0013):** flag `--pre-migration` (tolera só a ausência de `recovery_code_rotations`, `weekly_plans`, `weekly_plan_items`); tabelas internas `_cf_*` da Cloudflare ignoradas (o D1 remoto nega `pragma_table_info` nelas). `backup:drill` segue passando.
- **Limite:** como sessões e códigos de recuperação não entram no backup, uma restauração em produção **não** traria sessões/códigos; Time Travel é o mecanismo que preserva o estado completo e deve ser o primeiro recurso de rollback.

### 6.3 G3 executado: migrations 0014 e 0015 aplicadas em produção (2026-12-21)
- Bookmark de Time Travel anterior à operação guardado fora do repositório (`timetravel-before-0014.txt` na pasta do backup). Pendentes antes: exatamente `0014` e `0015`; aplicadas sem erro.
- **Depois:** 16 migrations registradas (última `0015`); users 1, passkeys 1, recovery_codes 10, sessions 4, audit_log 26 (todas iguais às de antes); `auth_challenges` 15 (linhas mantidas); 13 triggers; tabelas `recovery_code_rotations`, `weekly_plans`, `weekly_plan_items` criadas; `foreign_key_check` vazio; `quick_check` ok; `last_reauthenticated_at` nula nas 4 sessões antigas; `GET /api/v1/health` → 200.
- **O Worker em produção continua com o código antigo (deploy G4 não executado).** O schema novo é aditivo e compatível, mas a compatibilidade do Worker antigo com ele só foi analisada, não testada com tráfego real autenticado.

### 6.5 Segundo deploy: navegação "Dia a dia" (2026-12-21)
- Commit `3e887074b3bb258dc284ea4648ee5d9db389780e` da `main` (CI verde; PR #25), `deploy:check` e dry-run ok antes. **Versão em produção: `f77d0af4-cb1a-4630-b1ed-03189b6fd254`.** Versão anterior (rollback): `d0fac021-fae5-444e-a1a1-de391ef15bfc`. Sem alteração de banco, `RP_ID`, `ORIGIN` ou secrets.
- **Smoke test (sem autenticação):** `/api/v1/health` 200, `/` 200, `/api/v1/weekly-plan` 401.
- **Não verificado em produção:** a aparência da nova navegação (validação do proprietário no app).

### 6.6 Terceiro deploy: temas, endurecimento de segurança e nome AEGIS (2026-12-22)
- Commit `4381c96a008bb288583c3dacdb7ebba5233c621d` da `main` (CI verde; PRs #27, #29, #30), `deploy:check` e dry-run ok antes. **Versão em produção: `0ef074c4-2a96-4fd1-be1c-baee979c8c91`.** Versão anterior (rollback): `f77d0af4-cb1a-4630-b1ed-03189b6fd254`.
- **Configuração:** só `RP_NAME` mudou, de "Personal OS" para "AEGIS" (texto exibido no pedido de passkey). `RP_ID`, `ORIGIN`, secrets e banco inalterados. O arquivo local `wrangler.production.toml` (fora do Git) também foi atualizado.
- **Contém:** temas claro/escuro, correção S1 da auditoria (requisição anônima não grava no D1), nome AEGIS na interface e no manifest, formato de exportação `aegis-export`.
- **Smoke test (sem autenticação):** `/api/v1/health` 200, `/` 200, `/theme-init.js` 200, `/manifest.webmanifest` 200 com `name` AEGIS, `/api/v1/weekly-plan` 401, HSTS e CSP presentes.
- **Pendente (proprietário):** abrir o app, aceitar a atualização do PWA, conferir login com a passkey existente e a troca de tema em Configurações.

### 6.7 Quarto deploy: logotipo AEGIS e clareza de acesso (2026-12-22)
- Commit `0094725cba198e0d43c17d1f06f0bcde58a6fdc6` da `main` (CI verde; PR #32). **Versão em produção: `5629e691-23c9-4907-b284-122b9e853421`.** Versão anterior (rollback): `0ef074c4-2a96-4fd1-be1c-baee979c8c91`. Sem mudança de banco, `RP_ID`, `ORIGIN`, `RP_NAME` ou secrets.
- **Smoke test (sem autenticação):** `/api/v1/health` 200, `/` 200, `/icon-512.png` 200, `/favicon.svg` 200 (AEGIS), `/api/v1/weekly-plan` 401, manifest `AEGIS`, HSTS e CSP presentes.
- **Pendente (proprietário):** aceitar a atualização do PWA e conferir o logotipo; o ícone da tela inicial pode demorar a trocar (reinstalar o app resolve).

### 6.8 Quinto deploy: navegação v2 (2026-12-22)
- Commit `a86c3d1f0af06f428d64a9f44589c34ebc0482b0` da `main` (CI verde; PRs #33 e #34). **Versão em produção: `8b130cb4-163e-48df-9558-ee44eb2f21a2`.** Versão anterior (rollback): `5629e691-23c9-4907-b284-122b9e853421`. Sem mudança de banco, `RP_ID`, `ORIGIN`, `RP_NAME` ou secrets.
- **Smoke test (sem autenticação):** `/` 200, `/planejar` 200, `/api/v1/health` 200, `/api/v1/auth/me` 401, `/api/v1/tasks` 401, HSTS e CSP presentes.
- **Pendente (proprietário):** aceitar a atualização do PWA e conferir Hoje/Semana/Planejar/Revisar/Vida, a barra inferior no celular e a paleta (Ctrl/Cmd+K).

### 6.9 Sexto deploy: Cockpit v2 (2026-12-22)
- Commit `414f46e546cc35d3ccc6f314e060697eb41ee0ed` da `main` (CI verde; PR #36). **Versão em produção: `ae95200c-a6a6-4894-850d-6c59e0c9c5ae`.** Versão anterior (rollback): `8b130cb4-163e-48df-9558-ee44eb2f21a2`. Sem mudança de banco, `RP_ID`, `ORIGIN`, `RP_NAME` ou secrets.
- **Smoke test (sem autenticação):** `/` 200, `/planejar` 200, `/api/v1/health` 200, `/api/v1/auth/me` 401, `/api/v1/weekly-plan` 401, HSTS e CSP presentes.
- **Pendente (proprietário):** aceitar a atualização do PWA e conferir os blocos Atenção e Semana em um olhar na tela Hoje.

### 6.10 Sétimo deploy: Mapa e chips de origem (2026-12-22)
- Commit `e8d08b1487942ff2947898691e06e591841dcf0d` da `main` (CI verde; PR #38). **Versão em produção: `0602da0f-a6a2-4ac1-85ba-77fc72ed39b7`.** Versão anterior (rollback): `ae95200c-a6a6-4894-850d-6c59e0c9c5ae`. Sem mudança de banco, `RP_ID`, `ORIGIN`, `RP_NAME` ou secrets.
- **Smoke test (sem autenticação):** `/` 200, `/planejar/mapa` 200, `/api/v1/health` 200, `/api/v1/auth/me` 401, `/api/v1/tasks` 401, HSTS e CSP presentes.
- **Pendente (proprietário):** aceitar a atualização do PWA e conferir o Mapa (Planejar) e os chips de origem na lista de Tarefas.

### 6.11 Oitavo deploy: acabamento (Fase 13) (2026-12-22)
- Commit `a6506a544755056861b8660e98a9b6d3564728ba` da `main` (CI verde; PR #40). **Versão em produção: `f7479f53-8dca-41c3-9e2c-bff819786fb4`.** Versão anterior (rollback): `0602da0f-a6a2-4ac1-85ba-77fc72ed39b7`. Sem mudança de banco, `RP_ID`, `ORIGIN`, `RP_NAME` ou secrets.
- **Autorização:** a partir de 2026-12-22 o proprietário autorizou, de forma permanente neste projeto, commits, merge e deploy sem pedido prévio. Migrations remotas, escrita em dados de produção, secrets, DNS/domínio, `RP_ID` e `ORIGIN` continuam exigindo autorização específica.
- **Smoke test (sem autenticação):** `/` 200, `/planejar/mapa` 200, `/api/v1/health` 200, `/api/v1/auth/me` 401, `/api/v1/tasks` 401, HSTS e CSP presentes.

### 6.12 Nono deploy: auditoria ciclo 2 (2026-12-22)
- Commit `526ae7419ea88da1889d6c01793e348c8b79b4eb` (PR #50; CI verde). **Versão: `ff149011-5af8-4efa-8b79-975afac951f0`.** Rollback: `f7479f53-8dca-41c3-9e2c-bff819786fb4`. Sem mudança de banco, `RP_ID`, `ORIGIN` ou secrets.
- **Smoke test:** `/` 200, `/planejar/mapa` 200, health 200, rotas protegidas 401, setup sem token 403, cookie malformado 200, Permissions-Policy ampliada.

### 6.13 Décimo deploy: dependências (Hono 5, vitest 5, minor/patch) (2026-12-22)
- Commit `9d976dcff3609cd000a4459a002c8fc0dbbad1eb` (PRs #43–#47 do Dependabot; CI verde e 20/20 E2E Chromium locais). **Versão: `b14f2f85-3865-4dd7-9e7d-7d5255eaf07c`.** Rollback: `ff149011-5af8-4efa-8b79-975afac951f0`. Sem mudança de banco ou secrets.
- **Smoke test:** igual ao 6.12 (health 200, protegidas 401, setup sem token 403, cookie malformado 200, cabeçalhos de segurança presentes).
- Recusados: TypeScript 7 (typecheck falha) e `@types/node` 26 (runtime é Node 24).

### 6.14 Décimo primeiro deploy: auditoria ciclo 3 (2026-12-22)
- Commit `dee6c5e1946f151f15d029b1f27b33672224da5d` (PR #53; CI verde). **Versão: `a26e4776-51a3-4294-be0d-c06518c87ea0`.** Rollback: `b14f2f85-3865-4dd7-9e7d-7d5255eaf07c`. Sem mudança de banco ou secrets. Hashes de bundle de produção (`index-BpPhu5ED.js`) iguais ao build local da `main`.

### 6.15 Décimo segundo deploy: paleta sem estado residual + E2E no CI (2026-12-22)
- Commit `0dc3fa4ee40e1ed4df7d72f4350bd675c9ed3101` (PR #54; CI e E2E verdes). **Versão: `0aac55bf-6bf1-44a8-84d4-1072a38d0fad`.** Rollback: `a26e4776-51a3-4294-be0d-c06518c87ea0`. Sem mudança de banco ou secrets. Hash do bundle de produção (`index-DL6_iYh8.js`) igual ao build local.

## 7. Portas de autorização (todas exigem "sim" explícito do proprietário)
| Porta | Operação | Natureza |
|---|---|---|
| G0 | Mesclar PRs (um a um) e corrigir CI (opção A) | Git/GitHub |
| G1 | Verificação somente leitura de produção (§6) | Leitura remota |
| G2 | Backup lógico remoto (`backup:d1 --mode remote --allow-remote`) para disco local fora do Git | Leitura remota de dados privados |
| G3 | Aplicar migrations remotas (`wrangler d1 migrations apply --remote`) | **Escrita em produção** |
| G4 | Deploy do Worker (`deploy:prepare`/`deploy:check`/dry-run, depois publicação) | **Escrita em produção** |
| G5 | Qualquer alteração de secrets, `RP_ID`, `ORIGIN`, DNS ou domínio (não previsto) | **Escrita em produção** |

## 8. Sequência de execução (após G0)
1. **Pré-condições:** CI verde na base; ensaio local (§5) aprovado — feito em 2026-12-21, repetir se as migrations mudarem; relatório G1 sem divergências; `deploy:check` ok; `RP_ID`/`ORIGIN` de produção **inalterados**; backup G2 verificado (`manifest`/checksum) e restauração testada em banco local vazio; confirmar janela de Time Travel.
2. **Congelar:** sem outras mudanças em produção durante a janela; horário de baixa atividade (sistema é de um único usuário).
3. **G3:** aplicar migrations em ordem; conferir a lista aplicada, contagens iguais ou maiores que as do backup, `audit_log` íntegro, 13 triggers.
4. **G4:** `deploy` do Worker com a versão alvo; registrar o ID da versão.
5. **Smoke test somente leitura/baixo risco:** `GET /api/v1/health`, headers de segurança, `GET /` (SPA), rota autenticada sem sessão → 401.
6. **Validação física em produção (pelo proprietário):** login com a **passkey existente** de produção (celular/computador), verificar que tarefas/estudos anteriores continuam, criar uma tarefa `[TESTE PROD]`, planejar a semana, exportar dados pela UI. Não criar nova conta.
7. Registrar neste documento (§6) o SHA, a versão do Worker, as migrations aplicadas e os resultados.

## 9. Rollback
- **Código:** voltar para a versão anterior do Worker (`wrangler rollback`/versions) — escrita em produção, requer autorização.
- **Dados:** migrations são forward-only. Se a `0014` falhar, o arquivo é revertido; se houver dano lógico após aplicar, restaurar via **Time Travel** (janela do plano Free, a confirmar em G1) ou **backup G2**. Restauração em produção é escrita irreversível: exige autorização e backup do estado atual antes.
- **Não** recriar conta, **não** apagar passkeys, **não** alterar `RP_ID` para contornar falha.

## 10. Custo e limites (R$ 0)
Nenhuma etapa contrata serviço. Limites a observar no plano Free: D1 (leituras/escritas/dia, armazenamento), Workers (requisições/dia e CPU por requisição — a exportação foi desenhada em páginas por isso), observabilidade. Se algum limite for atingido: parar e informar, nunca migrar para plano pago.

## 11. Riscos e itens abertos
1. Estado real de produção desconhecido até G1; o plano pode mudar com o resultado.
2. Risco da `0014` (§4) só é fechado pelo ensaio e por G1.
3. Passkeys de produção e as de validação local são credenciais diferentes (hostnames distintos); a validação física local **não** valida o hostname de produção.
4. Decisão do proprietário sobre F4/Google pendente; ela define a numeração final e o escopo do deploy.
5. Limpeza futura (sem urgência, não executada): branches antigas (`delivery/d55-*`, `release/d35-d40-curated-*`, `fix/d55-5-*`, `preserve/*`, `baseline/*`) e 3 worktrees `/tmp/opencode/*` já inexistentes (`git worktree prune`). **Preservar até decisão explícita.**

### 6.16 Décimo terceiro deploy: ciclo de cobertura e `performance-pattern-v2` (2026-12-22)

- Commit `3cf68da72e13ad5f31bf7aeddcf4a40114cb9446` (PR #56; CI, CodeQL e E2E verdes). **Versão: `ac043df1-f179-4768-878a-9c9fe7100074`.** Rollback: `0aac55bf-6bf1-44a8-84d4-1072a38d0fad`. Sem mudança de banco ou secrets. Mudança de produto: séries alternadas deixam de ser classificadas como declínio. Smoke: `/` 200, `/planejar/mapa` 200, health 200, `auth/me` e `tasks` 401. Bundle `index-DL6_iYh8.js` igual ao build local.

### 6.17 Décimo quarto deploy: atualizações patch de dependências (2026-12-22)

- Commit `f6ad8af0238e0d4fc57c2c213f589e33b247dc4b` (PR #58; CI, CodeQL e E2E verdes). **Versão: `2108ea99-efc0-4629-aff2-093d9e3e609f`.** Rollback: `ac043df1-f179-4768-878a-9c9fe7100074`. Hono 5.0.5, wrangler 4.177.0, vite 8.4.5 e outros patches. Sem mudança de banco ou secrets. Smoke: `/` e `/planejar/mapa` 200, health 200, `auth/me` e `tasks` 401. Bundle `index-DL6_iYh8.js` igual ao build local.

### 6.18 Décimo quinto deploy: Finanças v2 (2026-12-22)

- Commit `d0c3d342c8567ff4d4339a2c703cf79fdf0baf52` (PR #60; CI, CodeQL e E2E verdes). **Versão: `cc505338-c4a5-4fae-81c7-c4d3981cd817`.** Rollback: `2108ea99-efc0-4629-aff2-093d9e3e609f`. Só frontend: sem migration, sem mudança de API ou secrets. Smoke: `/` e `/financas` 200, health 200, `auth/me` e `life/finance/accounts` 401. Bundle `index-BMrjegEh.js` igual ao build local (a primeira checagem ainda mostrou o hash antigo por propagação; confirmado cerca de 1 minuto depois).

### 6.19 Migration 0016 e décimo sexto deploy: Finanças completa (2026-12-22)

- **Autorização:** "sim" explícito do proprietário para backup, migration remota 0016 e deploy.
- **Backup (somente leitura):** `backup-d1.mjs --mode remote --allow-remote --pre-migration`; 48 tabelas, 140 linhas, migrations 0000–0015; SHA-256 do `data.sql` `bc9c21ee7befc6ece1f0bd3cc6b962bf35c06d92e2d15e4383cd327de6ba42e1`. Guardado fora do Git (`~/Projects/personal-os-preservation/prod-backup-20261222-pre0016/`, permissões 700/600) junto do bookmark de Time Travel anterior. O script foi corrigido: `PENDING_TABLES` agora lista só `finance_budgets` (as tabelas da 0014/0015 já existem em produção).
- **Migration:** `wrangler d1 migrations apply DB --remote`; pendente exatamente `0016` (1 `CREATE TABLE` e 2 índices, aditiva). Aplicada sem erro.
- **Depois:** users 1, passkeys 1, recovery_codes 10, sessions 7, audit_log 39 (todas iguais às de antes), `finance_budgets` 0; `foreign_key_check` vazio; `quick_check` ok; 13 triggers; última migration `0016`.
- **Deploy:** commit `863a06c36468ed56080416fc46839d045e7ecf56` (PR #62; CI, CodeQL e E2E verdes). **Versão: `02e121a7-d89e-40c9-89ac-309a2e78d897`.** Rollback de código: `cc505338-c4a5-4fae-81c7-c4d3981cd817` (a tabela nova é inofensiva para o código anterior). Smoke: `/` e `/financas` 200, health 200, `auth/me`, `finance-budgets` e `life/finance/accounts` 401. Bundle `index-BHERuLTL.js` igual ao build local.

### 6.20 Décimo sétimo deploy: caderninho para treino e saúde (2026-12-22)

- Commit `85dd041c6dc06a9dc0c5b1aef2f4e8c0eb9cfe40` (PR #64; CI, CodeQL e E2E verdes). **Versão: `dc6149eb-aab6-4c3b-a87c-686a6012e40d`.** Rollback: `02e121a7-d89e-40c9-89ac-309a2e78d897`. Só frontend: sem migration, sem mudança de API ou secrets. Smoke: `/`, `/saude` e `/treinamento` 200, health 200, `auth/me` e `life/health/metrics` 401. Bundle `index-Djk_iDzG.js` igual ao build local.

### 6.21 Décimo oitavo deploy: painéis de treino e saúde (2026-12-22)

- Commit `92244216de4d99b928ecae9baa42ce151ea40d20` (PR #66; CI, CodeQL e E2E verdes). **Versão: `8a5d9a5a-aa48-46e3-a1a9-e4708732b131`.** Rollback: `dc6149eb-aab6-4c3b-a87c-686a6012e40d`. Só frontend: sem migration, sem mudança de API ou secrets. Smoke: `/`, `/saude` e `/treinamento` 200, health 200, `auth/me` 401. Bundle `index-DRiliZtI.js` igual ao build local.
- **CI instável (registrado, não escondido):** a primeira execução do check obrigatório falhou por `HookTimeoutError` (10 s) no setup de `test/cockpit/daily-cycle.test.ts`, em runner lento; o PR não tocava a API. A reexecução passou. O limite de hooks da API foi elevado para 30 s.

### 6.22 Décimo nono deploy: revisão semanal integrada às áreas da vida (2026-12-22)

- Commit `35ea178e90a601537f4019b91232dcb11fee7365` (PR #68; CI, CodeQL e E2E verdes). **Versão: `a2a42f56-209b-4c6e-b0f8-c6228f1edf77`.** Rollback: `8a5d9a5a-aa48-46e3-a1a9-e4708732b131`. Só frontend: sem migration, sem mudança de API ou secrets. Smoke: `/`, `/revisao` 200, health 200, `auth/me` 401. Bundle `index-CEzWqYKB.js` igual ao build local.

### 6.23 Vigésimo deploy: estante de leitura e correções de integridade (2026-12-22)

- Commit `3a33555449c8da2ffa1bb7b7a0213f8cd8156c93` (PR #70; CI, CodeQL e E2E verdes). **Versão: `e775d6a0-0e13-4cb0-9af4-96ecaad867b0`.** Rollback: `a2a42f56-209b-4c6e-b0f8-c6228f1edf77`. Sem migration e sem mudança de secrets. Mudança de API: ao corrigir um registro de vida, os filhos ativos passam a apontar para a nova versão; corrigir métrica de saúde e registros com identificador externo deixa de dar 409. Smoke: `/` e `/conhecimento` 200, health 200, `auth/me` e `life/reading/materials` 401. Bundle `index-De9pabYs.js` igual ao build local.
- Produção tinha 0 registros de vida no momento do deploy (contagens da migration 0016), então nenhum dado existente foi afetado pelo comportamento antigo de correção.

### 6.24 Vigésimo primeiro deploy: módulo de carreira (2026-12-22)

- Commit `f7f661b` (PR #72; CI, CodeQL e E2E verdes). **Versão: `65e99ecc-31c0-4cbb-97fc-cf58eda9ce50`.** Rollback: `e775d6a0-0e13-4cb0-9af4-96ecaad867b0`. Só frontend: sem migration, sem mudança de API ou secrets. Smoke: `/` e `/carreira` 200, health 200, `auth/me` 401. Bundle `index-DH4lpHEu.js` igual ao build local.

### 6.25 Vigésimo segundo deploy: pipeline de carreira, revisão espaçada e meta de leitura (2026-12-22)

- **Migration 0017 (aditiva, tabela `personal_records`) aplicada em produção com autorização explícita do proprietário**, após backup (`prod-backup-20261222-pre0017`, 49 tabelas, 140 linhas, SHA-256 do `data.sql` igual ao do backup pré-0016, e bookmark de Time Travel `00000047-00000000-00005149-d4437cd40c7b8aa4b16609f888ae2198`). Depois: `foreign_key_check` vazio, `quick_check` ok, 13 gatilhos, 1 usuário, `personal_records` com 0 linhas.
- Commit `92f1e62` (PR #74; CI obrigatório e CodeQL verdes; o E2E Chromium falhou na primeira execução com `SQLITE_BUSY` no helper de reset do `auth.spec.ts`, banco local travado no runner, sem relação com a mudança, e passou na reexecução. Em PRs só de documentação o mesmo E2E também falhou de forma intermitente em outro teste: instabilidade conhecida do E2E em CI, ainda não corrigida). **Versão: `12564d1a-3c46-40f6-87f0-156ba5517cc2`.** Rollback do código: `65e99ecc-31c0-4cbb-97fc-cf58eda9ce50` (a tabela nova é aditiva e compatível com a versão anterior). Smoke: `/`, `/carreira` e `/conhecimento` 200, health 200, `auth/me` e `personal-records` 401. Bundle `index-CHfV5wUy.js` igual ao build local.

### 6.26 Vigésimo terceiro deploy: pendências das áreas da vida no Hoje (2026-12-22)

- Commit `bfdacfc` (PR #77, mais PR #76 com a estabilização do E2E; CI, CodeQL e E2E verdes). **Versão: `05a121b7-6533-4a3c-b8c8-8b8a4afa35d2`.** Rollback: `12564d1a-3c46-40f6-87f0-156ba5517cc2`. Só frontend: sem migration, sem mudança de API ou secrets. Smoke: `/` e `/hoje` 200, health 200, `auth/me` 401. Bundle `index-8yE3Sf3F.js` igual ao build local.

### 6.27 Vigésimo quarto deploy: rótulo acessível do botão Buscar (2026-12-22)

- Commit `d32345e` (PR #81 e PR #80; CI, CodeQL e E2E verdes). **Versão: `e60d4c34-2ddc-44c4-a616-e7b19326056f`.** Rollback: `05a121b7-6533-4a3c-b8c8-8b8a4afa35d2`. Só frontend: sem migration, sem mudança de API ou secrets. A varredura axe (WCAG A e AA) encontrou uma violação real, `label-content-name-mismatch` no botão Buscar do cabeçalho em 1280 px, corrigida; depois, 0 violações em 7 telas, 2 larguras e 2 temas. Smoke: `/` e `/hoje` 200, health 200, `auth/me` 401. Bundle `index-UwAhP1iu.js` igual ao build local.

### 6.28 Vigésimo quinto deploy: mensagens de falha claras (2026-12-22)

- Commit `1170e91` (PR #83; CI, CodeQL e E2E verdes). **Versão: `7d217d77-680a-465a-af66-3872070c56e2`.** Rollback: `e60d4c34-2ddc-44c4-a616-e7b19326056f`. Só frontend: sem migration, sem mudança de API ou secrets. Falta de rede, limite de requisições (429) e erro de servidor (5xx) passam a mostrar texto em português, sem código técnico, em todas as telas que usam o tratamento comum de falhas; conflito e validação mantêm a mensagem do servidor. Smoke: `/` e `/leitura` 200, health 200, `auth/me` 401. Bundle `index-DuwGzKx5.js` igual ao build local.

### 6.29 Deploys 26 e 27: exportação com reautenticação e CSV (2026-12-23)

- **Deploy 26 — auditoria de segurança.** Commit `1a1104f` (PR #85; CI, CodeQL e E2E verdes). **Versão: `b6f2ca63-9553-4c01-8dc1-a36851ba218d`.** Rollback: `7d217d77-680a-465a-af66-3872070c56e2`. `/api/v1/export/*` passa a exigir passkey reconfirmada nos últimos 10 minutos (403 caso contrário); a tela de exportação pede a confirmação e repete. Relatório: `docs/quality/SECURITY_AUDIT_20261223.md`. Sem migration nem mudança de secrets. Smoke: `export/manifest` sem sessão 401, health 200, bundle `index-BMmuaKoO.js` igual ao build local.
- **Deploy 27 — CSV.** Commit `6f7d54d` (PR #86; CI, CodeQL e E2E verdes). **Versão: `c118c6b9-b8c8-42d2-8755-211061d8234b`.** Rollback: `b6f2ca63-9553-4c01-8dc1-a36851ba218d`. Só frontend: CSV por tabela (finanças, saúde, treino, leitura, tempo e registros pessoais), gerado no navegador, UTF-8 com BOM e neutralização de fórmulas. Smoke: `/` e `/configuracoes` 200, health 200, `auth/me` 401. Bundle `index-BWHvGHol.js` igual ao build local.

### 6.30 Vigésimo oitavo deploy: botão Capturar tarefa (2026-12-23)

- Commit `9a06b65` (PR #88; CI, CodeQL e E2E verdes). **Versão: `309c9334-9f14-42f2-916a-3122d832ae09`.** Rollback: `c118c6b9-b8c8-42d2-8755-211061d8234b`. Só frontend. Defeito relatado pelo proprietário em uso real: o passo "Capturar tarefa" dos primeiros passos era um link para `/` estando já em `/`, e nada acontecia. Agora leva o foco ao campo de captura (E2E novo). Smoke: `/` 200, health 200, `auth/me` 401. Bundle `index-yOwRFOb-.js` igual ao build local.

### 6.31 Vigésimo nono deploy: formato AEGIS-TREINO (2026-12-23)

- Commit `aca447d` (PR #91; CI, CodeQL e E2E verdes). **Versão: `eaa70b7a-f927-42d0-bfd8-46015d8aad0e`.** Rollback: `309c9334-9f14-42f2-916a-3122d832ae09`. Só frontend, sem migration. O importador do caderninho aceita blocos `AEGIS-TREINO` (data, tipo, duração e exercícios no formato carga x repetições), calcula o volume de forma determinística, e avisa sobre séries incertas ou ambíguas (por exemplo `8/9`), que ficam fora do volume. A tela de Treinamento traz as instruções para o proprietário usar uma IA externa, por decisão dele, para transformar a foto em texto. O app não envia imagem a nenhum serviço, não usa API paga e não faz OCR. Smoke: `/` e `/treinamento` 200, health 200, `auth/me` 401. Bundle `index-BH91Md1Z.js` igual ao build local.

### 6.32 Trigésimo deploy: faixa de repetições (2026-12-23)

- Commit `4b11d4e` (PR #95; CI, CodeQL e E2E verdes). **Versão: `0ffc66df-1f07-4dad-9c0c-ba8fd26ac3b0`.** Rollback: `eaa70b7a-f927-42d0-bfd8-46015d8aad0e`. Só frontend. Esclarecimento do proprietário: `8/9` no caderno significa entre 8 e 9 repetições. O volume usa o menor valor (conservador), a faixa fica no texto da anotação, faixa invertida gera aviso e as instruções para a IA foram atualizadas. Primeiro deploy feito a partir do checkout original sincronizado. Smoke: `/` e `/treinamento` 200, health 200, `auth/me` 401. Bundle `index-BXjFMQTG.js` igual ao build local.

### 6.33 Trigésimo primeiro deploy: rotina de operação (2026-12-25)

- Commit `ef7a905` (PR #97; CI, CodeQL e E2E verdes). **Versão: `7b17382c-b6d1-4aca-8cea-6745da6c50ba`.** Rollback: `0ffc66df-1f07-4dad-9c0c-ba8fd26ac3b0`. Só frontend, CI e documentação: sem migration, sem mudança de API ou secrets. Entregue: lembrete de backup no Hoje (aparece se nunca exportou neste aparelho ou há 30+ dias; registro por aparelho), workflow agendado `Verificação de saúde da produção` (a cada 6 h; primeira execução manual com sucesso), runbook `docs/operations/OPERACAO_DIARIA.md` e alertas do Dependabot ativados no repositório (3 alertas moderados abertos: os de build já conhecidos).
- A varredura axe encontrou um contraste insuficiente real nos rótulos de grupo do menu lateral (3,91 contra o mínimo de 4,5), corrigido. O teste passou a esperar o fim das animações CSS e a imprimir a mensagem e o trecho do elemento nas falhas. Smoke: `/` e `/configuracoes` 200, health 200, `auth/me` 401. Bundle `index-DUHNI1y0.js` igual ao build local.

### 6.34 Trigésimo segundo deploy: avisos da PWA nas telas de acesso (2026-12-26)

- Commit `fac93d0` (PR #102; CI, CodeQL e E2E verdes). **Versão: `07584f2e-111d-46a2-9393-65d32fe6bed7`.** Rollback: `7b17382c-b6d1-4aca-8cea-6745da6c50ba`. Só frontend: sem migration, sem mudança de API ou secrets. A sugestão de instalação cobria o botão "Continuar" da tela "Guarde seus códigos"; agora só aparece com sessão aberta. Sem sessão, o aviso de nova versão ocupa espaço próprio no topo da página; com sessão, os avisos ficam acima da barra inferior do celular. E2E novo em 1280 e 360 px, com oferta de instalação e service worker em espera simulados (sem validação em aparelho físico). Inclui também a atualização de dependências de build do PR #101. Smoke: `/`, `/configuracoes` e `/treinamento` 200, health 200 com `db: ok`, `auth/me` e `export/manifest` 401. Bundle `index-MNWj9x7Y.js` igual ao build local.

### 6.35 Trigésimo terceiro deploy: login com sessões vencidas (2026-12-26)

- Commit `30b0795` (PR #105; CI, CodeQL e E2E verdes). **Versão: `49a85298-c0c8-4c4b-b2e5-da005fcaaefa`.** Rollback: `07584f2e-111d-46a2-9393-65d32fe6bed7`. Só API: sem migration, sem mudança de secrets. Sessões vencidas ou inativas ainda sem `revoked_at` ocupavam vagas do limite de 10 e faziam todo login responder 409; agora o próprio login as revoga, com auditoria (`actor_type = system`). A correção foi verificada por testes de API; o login em produção não foi exercitado no smoke. Smoke: `/`, `/hoje` e `/configuracoes` 200, health 200 com `db: ok`, `auth/me`, `export/manifest` e `tasks` 401. Bundle `index-BzxpGY3A.js` igual ao build local.

### 6.36 Trigésimo quarto deploy: token CSRF com duas abas (2026-12-26)

- Commit `23b7ace` (PR #108; CI, CodeQL e E2E verdes). **Versão: `040f395b-d05a-4710-a465-759c37aaf6b9`.** Rollback: `49a85298-c0c8-4c4b-b2e5-da005fcaaefa`. Só API: sem migration, sem mudança de secrets. `GET /auth/csrf` devolve o token do cookie quando ele é válido para a sessão atual, em vez de sempre emitir outro; antes, a segunda aba a salvar invalidava o token da primeira, que recebia 403. Smoke: `/`, `/hoje` e `/configuracoes` 200, health 200 com `db: ok`, `auth/me`, `export/manifest` e `tasks` 401; em `/auth/csrf`, sem sessão, duas chamadas devolveram o mesmo token e um cookie adulterado recebeu um novo. O fluxo com duas abas autenticadas foi verificado no E2E, não em produção. Bundle `index-BzxpGY3A.js` igual ao build local.

### 6.37 Trigésimo quinto deploy: divisão do módulo de planejamento (2026-12-26)

- Commit `90b64b7` (PR #110; CI, CodeQL e E2E verdes). **Versão: `31882b72-24e0-450f-9a5c-1fb608fb507d`.** Rollback: `040f395b-d05a-4710-a465-759c37aaf6b9`. Só API: sem migration, sem mudança de contrato ou secrets. `planning/service.ts` foi dividido em um arquivo por responsabilidade, sem mudar comportamento (testes de caracterização do PR #107 inalterados). Smoke: `/`, `/hoje`, `/configuracoes` e `/planejamento` 200, health 200 com `db: ok`, `auth/me`, `export/manifest`, `tasks`, `planning/dashboard`, `planning/cycles` e `planning/vision` 401. As telas de planejamento com sessão não foram exercitadas em produção. Bundle `index-BzxpGY3A.js` igual ao build local.

### 6.38 Trigésimo sexto deploy: edições simultâneas no planejamento (2026-12-26)

- Commit `8d109d7` (PR #112; CI, CodeQL e E2E verdes). **Versão: `e25eb7de-39dc-46f1-8324-26f1efaf2c2d`.** Rollback: `31882b72-24e0-450f-9a5c-1fb608fb507d`. Só API: sem migration, sem mudança de secrets. Em áreas, metas, ciclos, revisões e visão, a edição que perde a corrida de versão agora recebe 409 e não grava nada; antes recebia sucesso e, no ciclo, trocava as metas gravadas pela outra edição. Corrida reproduzida em testes de API, não em produção. Smoke: `/`, `/hoje`, `/configuracoes` e `/planejamento` 200, health 200 com `db: ok`, `auth/me`, `export/manifest`, `tasks`, `planning/dashboard`, `planning/cycles` e `planning/vision` 401. Bundle `index-BzxpGY3A.js` igual ao build local.

### 6.39 Trigésimo sétimo deploy: motivo da revogação na auditoria (2026-12-26)

- Commit `53004e7` (PR #114; CI, CodeQL e E2E verdes). **Versão: `f0f05067-400d-4c29-ac9c-7bdee78acbdc`.** Rollback: `e25eb7de-39dc-46f1-8324-26f1efaf2c2d`. Só API: sem migration, sem mudança de secrets. A auditoria passa a guardar os motivos definidos pelo código (`stale`, `lru`, `recovery`, `user` e `expired_before_new_prepare`); texto livre continua sendo removido. Registros anteriores permanecem com `{}`. Verificado por testes de API; nenhuma sessão foi revogada em produção para conferir. Smoke: `/`, `/hoje`, `/configuracoes` e `/planejamento` 200, health 200 com `db: ok`, `auth/me`, `export/manifest`, `tasks`, `planning/dashboard`, `planning/cycles` e `planning/vision` 401. Bundle `index-BzxpGY3A.js` igual ao build local.
