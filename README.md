# Vacina Já — Backend (API)

API do sistema **Vacina Já** (gestão de vacinação, contexto Angola/MINSA).

- **Stack:** Node.js + Express + TypeScript + SQLite (`better-sqlite3`)
- **Papel:** fonte de verdade para autenticação, validações clínicas, stock, relatórios e consulta pública do cartão por BI
- **Deploy alvo:** Render (Web Service + Disk)

## Funcionalidades

- Autenticação (`/api/auth/*`) e gestão de utilizadores (admin)
- Pacientes com validação estrita do BI angolano
- Consulta de BI/NIF por endpoint (`/api/lookup/bi/:bi`) com adaptador configurável
- Catálogo de vacinas (PAV/MINSA), administração com regras de elegibilidade
- Stock FIFO (lotes/frascos/doses/validade), desperdício e alertas
- Dashboard, alertas e relatórios (diário/mensal/histórico/desperdício/cobertura)
- **Consulta pública** do cartão por BI: `GET /api/public/cartao/:bi` (sem autenticação)
- Backup da base (admin): `GET /api/system/backup`

## Regras principais (servidor)

### BI angolano (obrigatório)
- Formato aceito: `^\d{9}[A-Z]{2}\d{3}$` (14 caracteres)
- Exemplo válido: `006151112LA041`
- Letras minúsculas, espaços, hífens, símbolos ou tamanho inválido são rejeitados com: **`número do bilhete incorrecto`**

### Vacinação / MINSA
- Vacinas de gravidez (`gravida`): apenas sexo feminino, idade >= 10 anos e `gravida = 1`
- Rotavírus: 1ª dose até 4 meses; 2ª dose até 7 meses
- BCG: bloqueada a partir de 1 ano
- Pentavalente/Pneumo: não iniciar após 2 anos
- Vitamina A: apenas >= 6 meses
- Bloqueio de dose duplicada no mesmo dia
- Stock decrementado de forma transacional (FIFO)

## Requisitos

- Node.js 20+

## Executar localmente

```bash
npm install
cp .env.example .env
npm run dev
```

- API: `http://localhost:3001` (ou `PORT` do `.env`)
- Health check: `GET /api/health`
- Build produção: `npm run build`
- Arranque produção: `npm run start`

## Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---:|---|
| `PORT` | não | Porta do servidor (Render define automaticamente) |
| `NODE_ENV` | sim (prod) | `production` no Render |
| `DATABASE_PATH` | sim (prod) | Caminho do SQLite. No Render: `/var/data/vacina_ja.db` |
| `CORS_ORIGIN` | sim | Origem(ens) do frontend, separadas por vírgula. Ex.: `https://seu-front.vercel.app` |
| `SESSION_SECRET` | sim (prod) | Segredo da aplicação/sessão |
| `ADMIN_DEFAULT_PASSWORD` | sim | Password inicial do utilizador `admin` |
| `ENFERMEIRO_DEFAULT_PASSWORD` | sim | Password inicial do utilizador `enfermeiro` |
| `EXPOSE_RESET_PASSWORD` | não | `true` só em desenvolvimento |
| `NIF_LOOKUP_API_URL` | não | URL do fornecedor autorizado para consulta BI/NIF (AGT) |
| `NIF_LOOKUP_API_KEY` | não | Chave do fornecedor (Bearer) |
| `NIF_LOOKUP_TIMEOUT_MS` | não | Timeout da consulta externa (default `7000`) |
| `NIF_LOOKUP_PROVIDER` | não | Nome do fornecedor (default `auto`) |

> **AGT/NIF:** não existe API pública gratuita documentada para consulta automática. Sem `NIF_LOOKUP_API_URL`, o endpoint de lookup responde `found:false` e o frontend pede preenchimento manual (sem inventar dados).

## Deploy no Render (passo a passo)

1. No Render, cria **New +** → **Web Service** e liga o repositório `vacinaja-BackEnde`.
2. Configura:
   - **Root Directory:** `.` (raiz do repo) / ou `backend` se usar monorepo
   - **Runtime:** Node
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm run start`
3. Adiciona um **Disk**:
   - **Mount Path:** `/var/data`
   - **Size:** 1 GB (ou o necessário)
4. Define as variáveis de ambiente:
   - `NODE_ENV=production`
   - `DATABASE_PATH=/var/data/vacina_ja.db`
   - `CORS_ORIGIN=https://SEU-FRONT.vercel.app` (URL real da Vercel)
   - `SESSION_SECRET=` (valor forte)
   - `ADMIN_DEFAULT_PASSWORD=` (valor forte)
   - `ENFERMEIRO_DEFAULT_PASSWORD=` (valor forte)
   - `EXPOSE_RESET_PASSWORD=false`
   - (opcional) `NIF_LOOKUP_API_URL` / `NIF_LOOKUP_API_KEY`
5. Faz deploy e testa:
   - `https://SUA-API.onrender.com/api/health` → deve responder `{ "status": "ok" ... }`

> O servidor escuta em `0.0.0.0` e usa `process.env.PORT` (compatível com Render).

## Endpoints principais

- **Auth:** `POST /api/auth/login`, `/register`, `/first-access`, `/forgot-password`
- **Utilizadores (admin):** `GET/POST /api/users`, `PUT/DELETE /api/users/:id`
- **Perfil:** `PUT /api/users/profile/:id`
- **Pacientes:** `GET/POST /api/pacientes`, `GET/PUT/DELETE /api/pacientes/:id`
- **Consulta BI (interno):** `GET /api/lookup/bi/:bi` (auth)
- **Consulta pública cartão:** `GET /api/public/cartao/:bi` (público)
- **Vacinas:** `GET/POST /api/vacinas`, `PUT/DELETE /api/vacinas/:id` (admin)
- **Vacinação:** `POST /api/administrar`
- **Stock:** `GET /api/stock`, `GET /api/stock/history`, `POST /api/stock/entrada`, `PUT/DELETE /api/stock/:id`, `POST /api/stock/waste`
- **Dashboard/Alertas:** `GET /api/dashboard/stats`, `GET /api/dashboard/recent`, `GET /api/alerts`
- **Relatórios:** `/api/reports/daily`, `/monthly`, `/patient-history/:id`, `/waste`, `/coverage`
- **Backup:** `GET /api/system/backup` (admin)

## Notas de segurança

- Autenticação atual por `x-user-id` (simples, compatível com o frontend atual). Para produção real, migrar para sessão/JWT assinada.
- Passwords no esquema atual em texto simples (compatibilidade). Para produção real, migrar para `bcrypt`/`argon2`.
- Configurar `CORS_ORIGIN` com o domínio real do frontend.
- Nunca expor `NIF_LOOKUP_API_KEY` no frontend.
