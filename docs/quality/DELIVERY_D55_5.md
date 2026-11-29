# Entrega D55.5 — Validação física assistida de autenticação cross-device

- **Data:** 2026-11-29
- **Base:** `ef3e0d2706ff7f8cd787c5f4937469eb31b98e57` (`origin/main`, PR #4 mergeado)
- **Branch:** `delivery/d55-5-physical-cross-device`
- **Clone isolado:** `/tmp/opencode/d55-5-physical-cross-device`
- **Commit de conteúdo:** `9e520e5a19e5e15d185e335ade64e8e0c2487c21`
- **Status técnico:** preparação automatizada concluída e checkpoint publicável; **validação física PENDENTE**
- **Status de produção:** **nenhuma operação de produção realizada**

## 1. Objetivo e escopo

Preparar e documentar a validação física assistida do fluxo cross-device real de passkeys/WebAuthn entre computador e celular, em ambiente local/isolado, sem deploy/migration remota/alteração de produção. Esta entrega não declara aprovação física antes da confirmação do usuário.

## 2. Estado inicial e integridade

- Worktree principal `/home/matheus/Projects/personal-OS` preservado (dirty, HEAD `9794b82911e3afd89199cf2aa08ad2b9aa8ae610`).
- `origin/main` confirmado com D55.4 integrada: `ef3e0d2 Merge pull request #4 from iMathCC/delivery/d55-4-security-hardening`.
- D55.2/3/4 lidos. Fluxo atual inspecionado: login discoverable WebAuthn (`/auth/login/options` sem `allowCredentials`, `userVerification: required`), verificação criptográfica via `@simplewebauthn/server`, desafios single-use/TTL, CSRF/Origin, rate limiting, sessões e audit log.
- Sem comandos Git destrutivos; sem alterações em produção.

## 3. Arquitetura do ambiente isolado

- **API/Worker:** `wrangler dev --local` no clone isolado, com D1 local Miniflare descartável.
- **Frontend:** assets construídos de `apps/web/dist` servidos pelo Worker local.
- **HTTPS:** certificado autoassinado local gerado por `scripts/prepare-browser-env.mjs` (`localhost.key`, `localhost.crt`).
- **Hostname/Origin de teste:** `https://localhost:8788` (desktop). RP_ID=`localhost`, ORIGIN=`https://localhost:8788`, APP_ENV=development, secrets de teste locais (`SETUP_TOKEN=browser-setup-token`, CSRF/IP salt de teste).
- **Isolamento:** estado em `/tmp/opencode/browser-env`; sem D1 remoto, sem R2 remoto, sem Worker remoto, sem DNS/secrets de produção.
- **Encerramento seguro:** parar `wrangler dev` (Ctrl+C ou kill do processo) e opcionalmente remover `/tmp/opencode/browser-env` e `/tmp/opencode/web` se desejar descartar o estado local.

## 4. Natureza do fluxo cross-device (WebAuthn real)

O fluxo suportado pelo código atual é **WebAuthn passkey discoverable com transporte híbrido/cross-device mediado pelo navegador/OS** (caBLE/hybrid), quando oferecido pelo navegador. O QR é gerado pelo navegador/OS, não pelo servidor Personal OS. O servidor gera e valida desafio criptográfico, verifica resposta WebAuthn e só então cria sessão.

**Implicação importante:** no fluxo híbrido nativo, o celular normalmente **não abre a página web do Personal OS**; ele lê o QR do navegador do desktop e conclui a cerimônia FIDO via OS/autenticador (Bluetooth/proximidade e túnel do ecossistema, conforme navegador/plataforma). Por isso, o item "abertura da origem correta no celular" não se aplica literalmente ao WebAuthn hybrid nativo; a validação de origem/cerimônia ocorre na verificação criptográfica WebAuthn (`rpId`/`origin` esperados) no servidor.

Nenhum mock, bypass, flag de sucesso ou endpoint de simulação foi adicionado.

## 5. Preparação técnica realizada

- Clone isolado criado; branch `delivery/d55-5-physical-cross-device`.
- `npm ci` executado no clone.
- Build/lint/typecheck/format/checks automatizados executados (ver seção 7).
- Browser env preparado com `scripts/prepare-browser-env.mjs --reset`.
- Nenhuma alteração de código de produto foi necessária para habilitar o fluxo WebAuthn discoverable/hybrid já existente; esta entrega foca preparação, evidência automatizada e roteiro físico assistido.

## 6. Roteiro de validação física assistida (PENDENTE)

> **Pré-condição:** executar em máquina local confiável, com computador e celular físicos do usuário. Não usar produção.

### Preparação do ambiente (computador)

1. No clone `/tmp/opencode/d55-5-physical-cross-device`, garantir build: `PATH=/tmp/node-v22.22.0-linux-x64/bin:$PATH npm run build`.
2. Preparar env isolado: `PATH=/tmp/node-v22.22.0-linux-x64/bin:$PATH node scripts/prepare-browser-env.mjs --reset`.
3. Iniciar servidor: `cd /tmp/opencode/browser-env && PATH=/tmp/node-v22.22.0-linux-x64/bin:$PATH node /tmp/opencode/d55-5-physical-cross-device/node_modules/wrangler/bin/wrangler.js dev --config /tmp/opencode/browser-env/wrangler.browser.toml --port 8788 --local --local-protocol https --https-key-path /tmp/opencode/browser-env/localhost.key --https-cert-path /tmp/opencode/browser-env/localhost.crt`.
4. Abrir no computador: `https://localhost:8788` (aceitar certificado autoassinado local apenas neste ambiente de teste).

### Roteiro físico

1. **Setup de teste (computador):** acessar `/setup`, criar usuário de teste local com passkey do computador/plataforma ou chave de segurança compatível. Guardar códigos de recuperação de teste.
2. **Confirmar sessão:** entrar no dashboard e verificar que está autenticado.
3. **Logout:** encerrar sessão no computador.
4. **Iniciar login cross-device:** em `/login`, clicar "Entrar com passkey". Quando o navegador oferecer, escolher opção de usar outro dispositivo/celular/chave próxima (QR/hybrid), se disponível.
5. **QR real:** observar QR exibido pelo navegador/OS do computador (não pelo app).
6. **Ler QR no celular:** usar câmera/sistema do celular compatível para ler QR. O celular deve abrir o fluxo FIDO/OS, não necessariamente a página web do Personal OS.
7. **Aprovar no celular:** confirmar presença/verificação biométrica/PIN no celular conforme solicitado pelo OS/autenticador.
8. **Conclusão no computador:** observar o navegador do computador concluir a autenticação e redirecionar para área autenticada.
9. **Verificar sessão:** confirmar que `/settings` mostra sessão ativa e que ações autenticadas funcionam.
10. **Auditoria:** opcionalmente verificar logs locais do wrangler por `api_request`/audit sem segredos; não expor tokens.

### Cenários negativos (assistidos, quando suportados pelo ambiente)

- Cancelar no celular/desktop: autenticação não deve concluir; nenhuma sessão criada.
- QR/desafio expirado: aguardar expiração/timeout e confirmar falha sem sessão.
- Repetir conclusão do mesmo desafio: deve ser rejeitada (single-use).
- Conectividade/proximidade insuficiente: falha esperada sem sessão.
- Origem inválida não é reproduzível com segurança sem alterar ambiente; validação é coberta por testes automatizados de segurança/origin.

### O que observar

- Desktop mostra opção cross-device/hybrid e QR do navegador/OS.
- Celular solicita verificação do autenticador.
- Após aprovação, desktop autentica sem digitar senha.
- Após cancelamento/falha, desktop permanece não autenticado.
- Nenhum segredo/token/código é exibido em logs.

## 7. Testes automatizados executados

| Comando | Resultado |
|---|---:|
| `npm run lint` | PASS |
| `npm run typecheck` | PASS |
| `npm run format:check` | PASS |
| `npm run build` | PASS |
| `npm run test -w @personal-os/domain` | PASS (3 files, 36 tests) |
| `npm run test -w @personal-os/web` | PASS (9 files, 45 tests) |
| `npm run test -w @personal-os/api` | PASS (28 files, 154 tests) |
| `npm run test:integration` | PASS (15 files, 55 tests) |
| `npm audit --audit-level=high` | PASS (exit 0; 8 moderate, 0 high/critical) |
| `npx playwright test --project=chromium --project=firefox --reporter=line` | PASS (15 passed, 7 skipped) |

Evidência de segurança automatizada relacionada: `apps/api/test/auth/cross-device.test.ts` cobre geração/validação de desafio, replay/reutilização, expiração, inválido/desconhecido, ausência de verificação criptográfica e independência entre contextos. E2E auth real Chromium cobre passkey/setup/login/revogação/expiração/recuperação.

## 8. Testes físicos

- **Testes físicos executados e confirmados pelo usuário:** nenhum.
- **Status da validação física:** **PENDENTE**.

Não declarar D55.5 integralmente concluída antes da confirmação física do usuário.

## 9. Limitações e riscos

- WebAuthn hybrid/cross-device depende de navegador/OS/autenticador/câmera/Bluetooth/proximidade; pode não estar disponível em todos os dispositivos.
- QR é gerado pelo navegador/OS, não pelo app; o celular pode não abrir a origem web do Personal OS no fluxo híbrido nativo.
- Certificado autoassinado de localhost exige aceite manual no desktop; ambiente não destinado a produção.
- Não foi executada validação física neste ciclo.

## 10. Confirmação de operações

Confirmo explicitamente que **nenhuma operação de produção foi realizada**: sem deploy, sem migration remota, sem escrita/alteração/apagamento em D1/R2/Worker remoto, sem alteração de secrets/DNS/domínio/RP_ID/ORIGIN de produção, sem merge.
