# Vacina Já — Backend (API)

API Node/Express + SQLite (better-sqlite3) para o sistema de gestão de vacinação **Vacina Já** (MINSA/Angola).
O frontend é servido separadamente (Vercel). Esta pasta é a **única** necessária para o backend no Render.

## Executar localmente

```bash
npm install
copy .env.example .env
npm run dev
```

- API local: `http://localhost:3001` (ou `PORT` definido no `.env`)
- Health check: `GET /api/health`
- Build de produção: `npm run build` → `npm start`

## Variáveis de ambiente

| Variável | Descrição |
| --- | --- |
| `PORT` | Porta do servidor (Render injeta automaticamente). |
| `DATABASE_PATH` | Caminho do SQLite. No Render use `/var/data/vacina_ja.db`. |
| `CORS_ORIGIN` | Origens permitidas, separadas por vírgula (ex.: `https://app.vercel.app`). |
| `SESSION_SECRET` | Chave secreta (obrigatória em produção). |
| `ADMIN_DEFAULT_PASSWORD` | Password inicial do utilizador `admin`. |
| `ENFERMEIRO_DEFAULT_PASSWORD` | Password inicial do utilizador `enfermeiro`. |
| `EXPOSE_RESET_PASSWORD` | `true` apenas em desenvolvimento para devolver a password temporária. |
| `NIF_LOOKUP_API_URL` | URL do fornecedor de consulta NIF/AGT (ex.: `https://api.fornecedor.ao/nif`). Sem esta variável, a consulta automática fica desativada e o sistema pede preenchimento manual. |
| `NIF_LOOKUP_API_KEY` | API key enviada como `Authorization: Bearer <key>`. |
| `NIF_LOOKUP_TIMEOUT_MS` | Timeout da consulta externa (por omissão `7000`). |
| `NIF_LOOKUP_PROVIDER` | Identificador do fornecedor (`auto` por omissão). |

> **Importante:** a AGT não disponibiliza uma API pública gratuita e documentada de consulta de contribuintes.
> O endpoint `/api/lookup/bi/:bi` foi desenhado com um adaptador configurável. Se não houver fornecedor
> autorizado configurado, devolve `found: false` com uma mensagem clara para preenchimento manual — nunca
> inventa dados.

## Deploy no Render

1. Crie um **Web Service** com `rootDir: backend` (ou use o `render.yaml` incluído).
2. Build Command: `npm install && npm run build`
3. Start Command: `npm run start`
4. Adicione um **Disk** em `/var/data` (para persistir o SQLite).
5. Defina as variáveis:
   - `NODE_ENV=production`
   - `DATABASE_PATH=/var/data/vacina_ja.db`
   - `CORS_ORIGIN=https://SEU-FRONT.vercel.app`
   - `SESSION_SECRET` (forte)
   - `ADMIN_DEFAULT_PASSWORD` / `ENFERMEIRO_DEFAULT_PASSWORD` (fortes)
   - `EXPOSE_RESET_PASSWORD=false`
   - (Opcional) `NIF_LOOKUP_API_URL` / `NIF_LOOKUP_API_KEY`

O servidor escuta em `0.0.0.0` para funcionar em containers/Render.

## Regras de negócio aplicadas no servidor (fonte de verdade)

### Bilhete de Identidade (BI) angolano
- Formato oficial: **14 caracteres** = `9 dígitos + 2 letras MAIÚSCULAS da província + 3 dígitos`.
- Exemplo válido: `006151112LA041`.
- São **rejeitados** com `Número do bilhete incorrecto`: letras minúsculas, espaços, hífens, acentos,
  símbolos, comprimento diferente de 14 ou blocos numéricos inválidos.
- O BI de pessoa singular é também o **NIF** (Lei n.º 4/09 e Lei n.º 3/21).

### Vacinação
- Vacinas do grupo `gravida` (ou com "grávida" no nome): **apenas** sexo feminino, idade ≥ 10 anos e `gravida = 1`.
- Vacinas do grupo `mif`: apenas sexo feminino, idade ≥ 10 e, para Td/ATT, ≥ 15 anos.
- O backend rejeita homens e crianças em vacinas de gravidez.
- Rotavírus: 1.ª dose até aos 4 meses; 2.ª dose até aos 7 meses.
- BCG: bloqueada a partir de 1 ano.
- Pentavalente/Pneumo: não iniciar após os 2 anos.
- Vitamina A: apenas ≥ 6 meses.
- Idade mínima/máxima e total de doses definidos por vacina.
- Bloqueio de dose duplicada no mesmo dia.
- Stock em FIFO, decremento transacional de doses e abertura automática de frascos.

### Vacinas semeadas (PAV/MINSA — Cartão de Vacinação)
BCG, Hepatite B, Polio Oral (VPO), Polio Injetável (VPI), Pentavalente, Pneumo 13, Rotavírus,
Malária (RTS,S/AS01), Vitamina A, Sarampo Rubéola, Febre Amarela, Albendazol,
Tétano-difteria (Td, MIF) e Tétano-difteria (Gestante).

## Endpoints principais

- Auth: `POST /api/auth/login`, `/api/auth/register`, `/api/auth/first-access`, `/api/auth/forgot-password`
- Utilizadores: `GET/POST /api/users` (admin), `PUT/DELETE /api/users/:id` (admin), `/api/users/profile/:id`
- Pacientes: `GET/POST /api/pacientes`, `GET/PUT/DELETE /api/pacientes/:id`
- Consulta BI/NIF: `GET /api/lookup/bi/:bi`
- Vacinas: `GET/POST /api/vacinas`, `PUT/DELETE /api/vacinas/:id` (admin)
- Vacinação: `POST /api/administrar`
- Stock: `GET /api/stock`, `GET /api/stock/history`, `POST /api/stock/entrada`, `PUT/DELETE /api/stock/:id`, `POST /api/stock/waste`
- Painel/alertas: `GET /api/dashboard/stats`, `GET /api/dashboard/recent`, `GET /api/alerts`
- Relatórios: `/api/reports/daily`, `/api/reports/monthly`, `/api/reports/patient-history/:id`, `/api/reports/waste`, `/api/reports/coverage`
- Backup: `GET /api/system/backup` (admin)

## Autenticação

O frontend envia o cabeçalho `x-user-id` em todos os pedidos autenticados.
O backend valida o utilizador, o estado da conta e, quando aplicável, o perfil de administrador.

## Notas de segurança

- Passwords são comparadas em texto simples no esquema atual (compatibilidade com a base existente).
  Para produção real, migrar para `bcrypt`/`argon2` e tokens de sessão assinados.
- Configure `CORS_ORIGIN` com o domínio exato do frontend.
- Nunca exponha `NIF_LOOKUP_API_KEY` no frontend.
