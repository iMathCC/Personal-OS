# AEGIS — estado atual (2026-12-26)

Documento vivo: é a fonte de verdade do "onde estamos". O registro de cada entrega fica na descrição do PR correspondente.

## Produção (verificado por smoke test; sem escrita de dados)
- URL: `https://personal-os.imathscc.workers.dev` (Worker `personal-os`; a URL é o `RP_ID` das passkeys e não muda).
- Versão: `f0f05067-400d-4c29-ac9c-7bdee78acbdc` (commit `53004e7`). Histórico e rollback de cada versão: `docs/operations/PRODUCTION_RELEASE_PLAN_D2.md` §6.
- Banco: migrations 0000–0017 aplicadas em produção. Nenhuma pendente.
- Custo recorrente: **R$ 0** (somente plano gratuito da Cloudflare; GitHub gratuito, repositório público).

## O que o produto faz hoje
- **Hoje** (cockpit): próxima ação ("Agora"), prioridades, **Atenção** (atrasos, semana sem plano, capacidade, bloqueios, projetos parados), **Semana em um olhar**, captura rápida, observações, revisão diária, guia de primeira execução (meta → tarefa → semana).
- **Semana**: plano semanal de 1–5 prioridades com capacidade e acompanhamento.
- **Planejar**: metas, projetos, tarefas, execução, planejamento e o **Mapa meta → projeto → tarefa** (com chips de origem nas tarefas).
- **Revisar** e **Vida**: revisões (inclui a **revisão semanal integrada** com finanças, treino e saúde) e as áreas de vida:
  - **Finanças**: contas, categorias, lançamentos, orçamento mensal por categoria, saldos.
  - **Treino e saúde**: importação do caderninho por texto (peso, sono, água, treino) e pelo formato `AEGIS-TREINO` gerado por IA externa a partir da foto; painéis de tendência.
  - **Leitura**: estante com progresso e ritmo, notas, revisão espaçada e meta semanal.
  - **Carreira**: conquistas com texto para currículo e pipeline de oportunidades.
  - **Estudos** e tempo.
- **Hoje** também mostra pendências das áreas da vida (orçamento estourado, próximo passo de carreira vencido, notas para revisar, lembrete de backup).
- Navegação em cinco destinos, paleta de comandos (Ctrl/Cmd+K), barra inferior no celular, temas claro/escuro, movimento reduzido, exportação de dados, PWA com shell offline e **sem cache de dados privados**.
- Exportação em JSON e CSV (exige passkey recente). Autenticação por passkeys com códigos de recuperação, sessões revogáveis e auditoria append-only.

## Qualidade e segurança (CI obrigatório na `main`)
- CI: format, lint, typecheck, testes (unitários + API), build, **precache da PWA (`verify:pwa`)** e `npm audit --audit-level=high`. CodeQL (security-extended) e Dependabot semanal ativos e gratuitos.
- E2E Chromium (passkey virtual) e varredura de acessibilidade axe (WCAG A e AA, 7 telas, 360 e 1280 px, claro e escuro), também no GitHub Actions (workflow `E2E`, gratuito; **check obrigatório da `main` desde 2026-12-23**, ao lado de `lint, typecheck, test e build`; a instabilidade de CI registrada no §6.25 foi corrigida no PR #76) e localmente antes de deploy.
- Auditorias: `docs/quality/SECURITY_AUDIT_20261222.md`, `..._CYCLE2.md` e `SECURITY_AUDIT_20261223.md`. Verificação externa da produção a cada 6 h (workflow `Verificação de saúde da produção`). `npm audit`: 0 vulnerabilidades (26/12/2026; `glob` do `workbox-build` fixado em `~15.0.9` por override no `package.json`). CodeQL: 0 alertas abertos (5 descartados, scripts de desenvolvimento).

## Pendências conhecidas
- **Validação física** (2026-12-23, relato do proprietário, execução manual do roteiro em computador e celular reais): acesso por passkey no computador e no celular, reautenticação, barra inferior, login por QR, uso diário (Hoje e revisão), finanças, treino e saúde pelo caderninho, leitura, carreira, exportação CSV/JSON e persistência após sair e entrar foram reportados como corretos. Não houve captura de evidências (prints, vídeo) nem medições; o leitor de tela (TalkBack) não consta como testado.
- **Entrega 3 restante:** integração com o vault Obsidian do AEGIS. **Entrega 4** (tendências, projeções, recomendações) ainda não iniciada.
- Histórico de carga por exercício: aguarda semanas de treinos registrados.
- Captura unificada (um campo que vira tarefa/observação/nota): depende de decisão de produto.
- Painel de contexto e linha do tempo: exigem endpoint novo.
- Modo offline com dados: decisão de privacidade do proprietário (hoje nenhuma resposta da API é guardada no aparelho; a exceção é a reflexão diária, um rascunho no `localStorage` do navegador, apagado ao sair ou quando a sessão expira).
- Opcional: prefixo `__Host-` nos cookies `pos_csrf`/`pos_vid`; renomear pacotes `@personal-os/*` para `@aegis/*`; limpeza de branches antigas (preservar até decisão explícita).
- Decisões de produto registradas como aceitas: contador de passkey em anomalia só audita; Google/QR/e-mail de login descartados (PR #17 fechado, branch preservada).

## Autorizações vigentes (proprietário)
Commits, merge e deploy neste projeto sem pedido prévio. Continuam exigindo autorização específica: migrations remotas, escrita/alteração de dados de produção, secrets, DNS/domínio, `RP_ID`/Origin. Custo sempre R$ 0.
