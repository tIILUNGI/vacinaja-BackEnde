import express from "express";
import { initDb, dbGet, dbAll, dbRun, dbExec, dbTransaction, dbKind } from './db.js';
import cors from "cors";
import path from "path";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import { env } from "./env.js";
import { validateAngolanBI, normalizeBI } from "./bi.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataDir = path.dirname(path.resolve(env.databasePath));
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// Database Initialization with optimized settings
await initDb();

// Initialize database schema with professional constraints and indices
await dbExec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    role TEXT DEFAULT 'enfermeiro',
    nome_completo TEXT NOT NULL,
    email TEXT,
    activated BOOLEAN DEFAULT 1,
    profile_picture TEXT,
    temporary_password TEXT
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    read BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS agendamentos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paciente_id INTEGER,
    vacina_id INTEGER,
    data_agendada DATE NOT NULL,
    hora_agendada TIME,
    status TEXT CHECK(status IN ('pendente', 'concluido', 'cancelado')) DEFAULT 'pendente',
    FOREIGN KEY (paciente_id) REFERENCES pacientes(id),
    FOREIGN KEY (vacina_id) REFERENCES vacinas(id)
  );

  CREATE TABLE IF NOT EXISTS pacientes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    data_nascimento DATE NOT NULL,
    sexo TEXT CHECK(sexo IN ('M', 'F')),
    gravida BOOLEAN DEFAULT 0,
    mulher_idade_fertil BOOLEAN DEFAULT 0,
    data_parto DATE,
    localidade TEXT,
    provincia TEXT,
    contacto_responsavel TEXT,
    numero_identificacao TEXT UNIQUE,
    criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_paciente_nome ON pacientes(nome);
  CREATE INDEX IF NOT EXISTS idx_paciente_bi ON pacientes(numero_identificacao);

  CREATE TABLE IF NOT EXISTS vacinas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    doses_por_frasco INTEGER NOT NULL,
    prazo_uso_horas INTEGER NOT NULL,
    grupo_alvo TEXT, -- crianca | mif | gravida | adulto | hpv
    total_doses_esquema INTEGER NOT NULL,
    idade_minima_meses INTEGER DEFAULT 0,
    idade_maxima_meses INTEGER DEFAULT 1200
  );

  CREATE TABLE IF NOT EXISTS frascos_stock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vacina_id INTEGER,
    lote TEXT NOT NULL,
    validade DATE NOT NULL,
    quantidade_original INTEGER NOT NULL,
    doses_restantes INTEGER NOT NULL,
    estado TEXT CHECK(estado IN ('disponivel', 'aberto', 'consumido', 'expirado')) DEFAULT 'disponivel',
    data_abertura DATETIME,
    data_expiracao_uso DATETIME,
    data_entrada DATE DEFAULT CURRENT_DATE,
    FOREIGN KEY (vacina_id) REFERENCES vacinas(id)
  );
  CREATE INDEX IF NOT EXISTS idx_stock_vacina ON frascos_stock(vacina_id, estado);

  CREATE TABLE IF NOT EXISTS administracoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paciente_id INTEGER,
    vacina_id INTEGER,
    frasco_id INTEGER,
    user_id INTEGER,
    numero_dose INTEGER NOT NULL,
    data_administracao DATE DEFAULT CURRENT_DATE,
    hora_administracao TIME DEFAULT CURRENT_TIME,
    observacoes TEXT,
    FOREIGN KEY (paciente_id) REFERENCES pacientes(id),
    FOREIGN KEY (vacina_id) REFERENCES vacinas(id),
    FOREIGN KEY (frasco_id) REFERENCES frascos_stock(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS idx_admin_data ON administracoes(data_administracao);

  CREATE TABLE IF NOT EXISTS desperdicio (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    frasco_id INTEGER,
    doses_desperdicadas INTEGER NOT NULL,
    motivo TEXT CHECK(motivo IN ('prazo_expirado', 'validade_vencida', 'outro')),
    data_registo DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (frasco_id) REFERENCES frascos_stock(id)
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    acao TEXT NOT NULL,
    entidade TEXT,
    entidade_id INTEGER,
    detalhes TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
`);

// Migracoes leves para bases de dados ja existentes (Render/volume persistente)

try {
  const row = await dbGet("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'") as any;
  const sql = String(row?.sql || '');
  if (sql.includes("CHECK(role IN ('admin', 'enfermeiro'))")) {
    await dbExec(`
      BEGIN TRANSACTION;
      CREATE TABLE users_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        role TEXT DEFAULT 'enfermeiro',
        nome_completo TEXT,
        email TEXT,
        profile_picture TEXT,
        activated INTEGER DEFAULT 0,
        temporary_password TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO users_new (id,username,password,role,nome_completo,email,profile_picture,activated,temporary_password,created_at)
      SELECT id,username,password,role,nome_completo,email,profile_picture,activated,temporary_password,created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      COMMIT;
    `);
    console.log('Migracao: tabela users atualizada para suportar novos perfis.');
  }
} catch (e) {
  try { await dbExec('ROLLBACK'); } catch {}
  console.error('Migracao users falhou:', e);
}
const ensureColumn = async (table: string, column: string, definition: string) => {
  const columns = await dbAll(`PRAGMA table_info(${table})`) as any[];
  if (!columns.some((c) => c.name === column)) {
    await dbExec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
};
await ensureColumn('pacientes', 'provincia', 'TEXT');

// Seed initial data
const seedData = async () => {
  const userCount = await dbGet("SELECT COUNT(*) as count FROM users") as any;
  if (userCount.count === 0) {
    await dbRun("INSERT INTO users (username, password, role, nome_completo) VALUES (?, ?, ?, ?)", ['admin', env.adminDefaultPassword, 'admin', 'Administrador do Posto']);
    await dbRun("INSERT INTO users (username, password, role, nome_completo) VALUES (?, ?, ?, ?)", ['enfermeiro', env.enfermeiroDefaultPassword, 'enfermeiro', 'Enfermeiro de Turno']);
  }

  // Catalogo PAV/MINSA (Cartao de Vacinacao). A lista e idempotente: numa base
  // de dados ja existente apenas sao inseridas as vacinas que faltarem.
  const initialVaccines: Array<[string, number, number, string, number, number, number]> = [
    // nome, doses/frasco, prazo de uso (h), grupo alvo, doses do esquema, idade min (meses), idade max (meses)
    ["BCG", 20, 6, "crianca", 1, 0, 12],                    // dose unica ao nascer (zero dose)
    ["Hepatite B", 10, 168, "crianca", 1, 0, 1],            // dose unica ao nascer
    ["Polio Oral (VPO)", 20, 168, "crianca", 3, 0, 60],     // 2, 4 e 6 meses
    ["Polio Injetavel (VPI)", 5, 168, "crianca", 2, 2, 60], // 4 e 9 meses
    ["Pentavalente", 10, 168, "crianca", 3, 2, 24],         // 2, 4 e 6 meses
    ["Pneumo 13", 4, 168, "crianca", 3, 2, 24],             // 2, 4 e 6 meses
    ["Rotavirus", 1, 168, "crianca", 2, 2, 7],              // 2 e 4 meses (limites estritos)
    ["Malaria (RTS,S/AS01)", 10, 6, "crianca", 4, 5, 24],   // 5, 6, 9 e 21 meses
    ["Vitamina A", 1, 168, "crianca", 2, 6, 60],            // 6 meses + reforcos
    ["Sarampo Rubéola", 10, 6, "crianca", 2, 9, 24],        // 9 meses + reforco 15-21 meses
    ["Febre Amarela", 10, 6, "crianca", 1, 9, 24],          // dose unica aos 9 meses
    ["Albendazol", 1, 168, "crianca", 1, 12, 60],           // desparasitacao (12 meses+)
    ["Tetano-difteria (Td)", 10, 168, "mif", 5, 60, 1200],  // reforco a partir dos 5 anos (MIF)
    ["Tetano-difteria (Gestante)", 10, 168, "gravida", 2, 120, 720], // apenas gestantes
  ];

  for (const v of initialVaccines) {
    const exists = await dbGet("SELECT id FROM vacinas WHERE nome = ?", [v[0]]);
    if (!exists) {
      await dbRun(
        `INSERT INTO vacinas (nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        v as any
      );
    }
  }
};
await seedData();

function getAgeInfo(dateStr: string) {
  const birth = new Date(dateStr);
  const now = new Date();
  let years = now.getFullYear() - birth.getFullYear();
  let months = now.getMonth() - birth.getMonth();
  let days = now.getDate() - birth.getDate();
  if (days < 0) { months -= 1; const last = new Date(now.getFullYear(), now.getMonth(), 0); days += last.getDate(); }
  if (months < 0) { years -= 1; months += 12; }
  return { years, months, days, totalMonths: years * 12 + months };
}

function normalizeBool(v: any) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

/** Remove acentos e normaliza texto para comparacao de nomes de vacinas. */
function normalizeText(v: any) {
  return String(v ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Converte datas comuns (YYYY-MM-DD, DD/MM/YYYY, YYYYMMDD) para YYYY-MM-DD. */
function normalizeDateForInput(v: any): string | null {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

function normalizeSexoForPatient(v: any): 'M' | 'F' | null {
  const s = normalizeText(v);
  if (['m', 'masculino', 'male', 'homem'].includes(s)) return 'M';
  if (['f', 'feminino', 'female', 'mulher'].includes(s)) return 'F';
  return null;
}

/** Mapeia respostas heterogeneas de fornecedores NIF/AGT para o nosso paciente. */
function mapLookupPayload(payload: any, bi: string) {
  const root = payload?.data ?? payload?.contribuinte ?? payload?.result ?? payload?.results ?? payload ?? {};
  const data = Array.isArray(root) ? (root[0] || {}) : root;
  const get = (...keys: string[]) => {
    for (const key of keys) {
      const parts = key.split('.');
      let cur: any = data;
      for (const p of parts) cur = cur?.[p];
      if (cur !== undefined && cur !== null && String(cur).trim() !== '') return cur;
    }
    return null;
  };

  const nome = get('nome', 'nome_completo', 'name', 'full_name', 'designacao', 'contribuinte', 'nomeContribuinte');
  const nascimentoRaw = get('data_nascimento', 'dataNascimento', 'birth_date', 'birthDate', 'nascimento');
  const sexo = normalizeSexoForPatient(get('sexo', 'genero', 'gender', 'sex'));
  const provincia = get('provincia', 'province', 'provincia_emissao');
  const bairro = get('bairro', 'neighborhood');
  const municipio = get('municipio', 'municipality', 'concelho');
  const morada = get('morada', 'endereco', 'address', 'residencia');
  const localidade = morada || [bairro, municipio, provincia].filter(Boolean).join(', ') || null;
  const contacto = get('telefone', 'contacto', 'telemovel', 'phone', 'mobile', 'celular');

  if (!nome && !nascimentoRaw && !localidade) return null;

  return {
    nome: nome ? String(nome).trim() : '',
    data_nascimento: normalizeDateForInput(nascimentoRaw),
    sexo,
    provincia: provincia ? String(provincia).trim() : null,
    localidade: localidade ? String(localidade).trim() : null,
    contacto_responsavel: contacto ? String(contacto).trim() : null,
    numero_identificacao: bi,
  };
}

function validatePatientData(data: any): string | null {
  if (!data.nome || typeof data.nome !== 'string' || data.nome.trim().length < 3) {
    return 'Nome e obrigatorio (minimo 3 caracteres).';
  }
  if (!/^[\p{L}\p{M}'’\-\s.]{3,120}$/u.test(data.nome.trim())) {
    return 'Nome invalido. Use apenas letras e espacos.';
  }
  if (!data.data_nascimento) {
    return 'Data de nascimento e obrigatoria.';
  }
  const birthDate = new Date(data.data_nascimento);
  if (isNaN(birthDate.getTime())) {
    return 'Data de nascimento invalida.';
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (birthDate > today) {
    return 'Data de nascimento nao pode ser futura.';
  }
  const age = getAgeInfo(data.data_nascimento);
  if (age.years > 120) {
    return 'Idade nao pode ser superior a 120 anos.';
  }
  if (!data.sexo || !['M', 'F'].includes(data.sexo)) {
    return 'Sexo invalido.';
  }
  const biValue = data.numero_identificacao ? String(data.numero_identificacao).trim() : '';
  if (biValue) {
    const bi = validateAngolanBI(biValue);
    if (!bi.ok) return bi.error || 'N?mero do bilhete incorrecto.';
  }
  if (data.contacto_responsavel && !/^[0-9+\s-]{7,20}$/.test(String(data.contacto_responsavel).trim())) {
    return 'Contacto telefonico invalido.';
  }
  if (data.localidade && String(data.localidade).trim().length < 2) {
    return 'Localidade invalida.';
  }
  if (data.provincia && !/^[\p{L}\p{M}'’.\-\s]{2,60}$/u.test(String(data.provincia).trim())) {
    return 'Provincia invalida.';
  }
  const gravida = normalizeBool(data.gravida);
  if (gravida) {
    if (data.sexo !== 'F') {
      return 'Regra de negocio: paciente do sexo masculino nao pode constar como gravida.';
    }
    if (age.years < 10) {
      return 'Regra de negocio: crianca nao pode constar como gravida.';
    }
    if (age.years > 60) {
      return 'Regra de negocio: idade incompativel com estado de gravidez.';
    }
  }
  if (data.data_parto) {
    const parto = new Date(data.data_parto);
    if (isNaN(parto.getTime())) return 'Data de parto invalida.';
    if (parto > today) return 'Data de parto nao pode ser futura.';
    if (parto < birthDate) return 'Data de parto nao pode ser anterior a data de nascimento.';
    if (data.sexo !== 'F') return 'Data de parto so pode ser registada para paciente do sexo feminino.';
  }
  return null;
}

async function startServer() {
  const app = express();
  const PORT = env.port;

  app.disable('x-powered-by');

  // Cabeçalhos de segurança
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (env.isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // CORS (frontend Vercel + local dev)
  app.use(cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      const allowed = env.corsOrigins.includes(origin)
        || /\.vercel\.app$/.test(origin)
        || /^http:\/\/localhost(:\d+)?$/.test(origin)
        || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
      if (allowed || !env.isProduction) return cb(null, true);
      return cb(new Error('Origin not allowed by CORS'));
    },
    methods: ['GET','POST','PUT','DELETE','OPTIONS'],
    allowedHeaders: ['Content-Type','Authorization','x-user-id'],
  }));

  app.use(express.json({ limit: '1mb' }));

  const authenticate = async (req: any, res: any, next: any) => {
    const headerId = req.headers['x-user-id'];
    const userId = Array.isArray(headerId) ? headerId[0] : (headerId || req.body?.userId || req.query?.userId);
    if (!userId) {
      return res.status(401).json({ error: 'Nao autorizado. Inicie sessao novamente.' });
    }
    const user = await dbGet("SELECT id, username, role, nome_completo, email, activated FROM users WHERE id = ?", [userId]) as any;
    if (!user) {
      return res.status(401).json({ error: 'Utilizador invalido.' });
    }
    if (user.activated === 0) {
      return res.status(403).json({ error: 'Conta nao ativada.' });
    }
    req.user = user;
    next();
  };

  const requireAdmin = (req: any, res: any, next: any) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso restrito a administradores.' });
    }
    next();
  };

  app.get('/api/health', async (_req, res) => {
    res.json({
      status: 'ok',
      service: 'Vacina Ja API',
      environment: env.nodeEnv,
      lookupConfigured: Boolean(env.nifLookupUrl),
      timestamp: new Date().toISOString(),
    });
  });

  // Middleware for simple logging
  const logAction = async (userId: number, acao: string, entidade?: string, entidadeId?: number | null, detalhes?: string) => {
    try {
      await dbRun("INSERT INTO audit_logs (user_id, acao, entidade, entidade_id, detalhes) VALUES (?, ?, ?, ?, ?)", [userId, acao, entidade, entidadeId, detalhes]);
    } catch (e) {
      console.error("Audit log error:", e);
    }
  };

  // Auth API
  app.post("/api/auth/login", async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Utilizador e palavra-passe sao obrigatorios.' });
    const user = await dbGet("SELECT * FROM users WHERE username = ? AND password = ?", [username, password]) as any;
    if (user) {
      if (!user.activated && user.temporary_password !== password) {
         return res.status(403).json({ error: "Conta não ativada. Use o Primeiro Acesso." });
      }
      await logAction(user.id, "LOGIN", "users", user.id);
      const { password: _, temporary_password: __, ...userWithoutPass } = user;
      res.json(userWithoutPass);
    } else {
      res.status(401).json({ error: "Credenciais inválidas" });
    }
  });

  app.post("/api/auth/first-access", async (req, res) => {
    const { username, tempPassword, newPassword } = req.body || {};
    if (!username || !tempPassword) return res.status(400).json({ error: 'Utilizador e palavra-passe temporaria sao obrigatorios.' });
    if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'A nova palavra-passe deve ter no minimo 6 caracteres.' });
    const user = await dbGet("SELECT * FROM users WHERE username = ? AND (password = ? OR temporary_password = ?)", [username, tempPassword, tempPassword]) as any;
    
    if (user) {
      await dbRun("UPDATE users SET password = ?, temporary_password = NULL, activated = 1 WHERE id = ?", [newPassword, user.id]);
      await logAction(user.id, "FIRST_ACCESS_ACTIVATE", "users", user.id);
      const { password: _, temporary_password: __, ...userWithoutPass } = user;
      res.json({ ...userWithoutPass, activated: 1 });
    } else {
      res.status(401).json({ error: "Credenciais temporárias inválidas" });
    }
  });

  app.post("/api/auth/forgot-password", async (req, res) => {
    const { email } = req.body;
    const user = await dbGet("SELECT id FROM users WHERE email = ?", [email]) as any;
    if (user) {
      const newTempPass = Math.random().toString(36).slice(-8);
      await dbRun("UPDATE users SET temporary_password = ? WHERE id = ?", [newTempPass, user.id]);
      // Em produção, nunca expor a palavra-passe temporária na resposta
      if (env.isProduction && !env.exposeResetPassword) {
        res.json({ success: true, message: "Se o email existir, receberá instruções de recuperação." });
      } else {
        res.json({ success: true, message: "Email enviado com sucesso (Simulado)", tempPass: newTempPass });
      }
    } else {
      res.status(404).json({ error: "Email não encontrado" });
    }
  });

  app.post("/api/auth/register", authenticate, requireAdmin, async (req, res) => {
    const { username, password, nome_completo, email } = req.body || {};
    try {
      if (!username || !/^[A-Za-z0-9._-]{3,30}$/.test(String(username).trim())) return res.status(400).json({ error: 'Username invalido (3-30 caracteres: letras, numeros, ponto, hifen ou underscore).' });
      if (!password || String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });

      const info = await dbRun(`
        INSERT INTO users (username, password, role, nome_completo, email, activated)
        VALUES (?, ?, 'enfermeiro', ?, ?, 1)
      `, [String(username).trim(), password, String(nome_completo).trim(), String(email).trim()]);
      res.json({ id: info.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: "Utilizador ou email já existe" });
    }
  });

  // Users API
  app.get("/api/users", authenticate, requireAdmin, async (req, res) => {
    const users = await dbAll("SELECT id, username, role, nome_completo FROM users ORDER BY nome_completo ASC");
    res.json(users);
  });

  app.post("/api/users", authenticate, requireAdmin, async (req, res) => {
    const { username, password, role, nome_completo, email, temporary_password } = req.body || {};
    try {
      if (!username || String(username).trim().length < 3) return res.status(400).json({ error: 'Username invalido (minimo 3 caracteres).' });
      if (!/^[A-Za-z0-9._-]{3,30}$/.test(String(username).trim())) return res.status(400).json({ error: 'Username invalido. Use letras, numeros, ponto, hifen ou underscore.' });
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      const allowedRoles = ['admin','medico','enfermeiro','laboratorio'];
    if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Perfil invalido.' });
      if (!password || String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });
      if (temporary_password && String(temporary_password).length < 6) return res.status(400).json({ error: 'Palavra-passe temporaria deve ter no minimo 6 caracteres.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });

      if (temporary_password) {
        // Create user with temporary password (admin creates user)
        const info = await dbRun(`
          INSERT INTO users (username, password, role, nome_completo, email, activated, temporary_password)
          VALUES (?, ?, ?, ?, ?, 0, ?)
        `, [String(username).trim(), password, role, String(nome_completo).trim(), email || null, temporary_password]);
        res.json({ id: info.lastInsertRowid });
      } else {
        const info = await dbRun(`
          INSERT INTO users (username, password, role, nome_completo, email)
          VALUES (?, ?, ?, ?, ?)
        `, [String(username).trim(), password, role, String(nome_completo).trim(), email || null]);
        res.json({ id: info.lastInsertRowid });
      }
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe um utilizador com este username.' });
      res.status(400).json({ error: e.message || 'Erro ao criar utilizador.' });
    }
  });

  app.put("/api/users/:id", authenticate, requireAdmin, async (req, res) => {
    const { username, password, role, nome_completo, email } = req.body;
    try {
      if (!username || String(username).trim().length < 3) return res.status(400).json({ error: 'Username invalido (minimo 3 caracteres).' });
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      const allowedRoles = ['admin','medico','enfermeiro','laboratorio'];
    if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Perfil invalido.' });
      if (password && String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });

      const existing = await dbGet("SELECT id FROM users WHERE id = ?", [req.params.id]) as any;
      if (!existing) return res.status(404).json({ error: 'Utilizador nao encontrado.' });

      if (password) {
        await dbRun(`
          UPDATE users SET username = ?, password = ?, role = ?, nome_completo = ?, email = ?
          WHERE id = ?
        `, [String(username).trim(), password, role, String(nome_completo).trim(), email || null, req.params.id]);
      } else {
        await dbRun(`
          UPDATE users SET username = ?, role = ?, nome_completo = ?, email = ?
          WHERE id = ?
        `, [String(username).trim(), role, String(nome_completo).trim(), email || null, req.params.id]);
      }
      await logAction((req as any).user.id, "UPDATE_USER", "users", Number(req.params.id));
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao atualizar utilizador.' });
    }
  });

  app.delete("/api/users/:id", authenticate, requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (id === (req as any).user.id) return res.status(400).json({ error: 'Nao pode eliminar a sua propria conta.' });
      const target = await dbGet("SELECT id, role FROM users WHERE id = ?", [id]) as any;
      if (!target) return res.status(404).json({ error: 'Utilizador nao encontrado.' });
      if (target.role === 'admin') {
        const admins = await dbGet("SELECT COUNT(*) as c FROM users WHERE role='admin'") as any;
        if ((admins?.c || 0) <= 1) return res.status(400).json({ error: 'Nao e possivel eliminar o ultimo administrador.' });
      }
      await dbRun("DELETE FROM users WHERE id = ?", [id]);
      await logAction((req as any).user.id, "DELETE_USER", "users", id);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao eliminar utilizador.' });
    }
  });

  app.get("/api/users/profile/:id", authenticate, async (req, res) => {
    const user = await dbGet("SELECT id, username, role, nome_completo, email, profile_picture FROM users WHERE id = ?", [req.params.id]);
    if (user) res.json(user);
    else res.status(404).json({ error: "Usuário não encontrado" });
  });

  app.put("/api/users/profile/:id", authenticate, async (req, res) => {
    const { nome_completo, email, profile_picture, password } = req.body || {};
    try {
      if (Number(req.params.id) !== Number((req as any).user.id) && (req as any).user.role !== 'admin') {
        return res.status(403).json({ error: 'Nao tem permissao para alterar este perfil.' });
      }
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });
      if (password && String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });

      const exists = await dbGet("SELECT id FROM users WHERE id = ?", [req.params.id]) as any;
      if (!exists) return res.status(404).json({ error: "Usuário não encontrado" });

      if (password) {
        await dbRun("UPDATE users SET nome_completo = ?, email = ?, profile_picture = ?, password = ? WHERE id = ?", [String(nome_completo).trim(), email || null, profile_picture || null, password, req.params.id]);
      } else {
        await dbRun("UPDATE users SET nome_completo = ?, email = ?, profile_picture = ? WHERE id = ?", [String(nome_completo).trim(), email || null, profile_picture || null, req.params.id]);
      }
      await logAction((req as any).user.id, "UPDATE_PROFILE", "users", Number(req.params.id));
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao atualizar perfil.' });
    }
  });

  // Notifications API
  app.get("/api/notifications/:userId", authenticate, async (req, res) => {
    const notifications = await dbAll("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 20", [req.params.userId]);
    res.json(notifications);
  });

  app.put("/api/notifications/read/:id", authenticate, async (req, res) => {
    await dbRun("UPDATE notifications SET read = 1 WHERE id = ?", [req.params.id]);
    res.json({ success: true });
  });

  app.delete("/api/notifications/:id", authenticate, async (req, res) => {
    await dbRun("DELETE FROM notifications WHERE id = ?", [req.params.id]);
    res.json({ success: true });
  });

  // Appointments (Agendamentos) API
  app.get("/api/agendamentos/today", authenticate, async (req, res) => {
    const appointments = await dbAll(`
      SELECT a.*, p.nome as paciente_nome, v.nome as vacina_nome
      FROM agendamentos a
      JOIN pacientes p ON a.paciente_id = p.id
      JOIN vacinas v ON a.vacina_id = v.id
      WHERE a.data_agendada = date('now') AND a.status = 'pendente'
      ORDER BY a.hora_agendada ASC
    `);
    res.json(appointments);
  });

  app.post("/api/agendamentos", authenticate, async (req, res) => {
    const { paciente_id, vacina_id, data_agendada, hora_agendada } = req.body;
    try {
      const info = await dbRun("INSERT INTO agendamentos (paciente_id, vacina_id, data_agendada, hora_agendada) VALUES (?, ?, ?, ?)", [paciente_id, vacina_id, data_agendada, hora_agendada]);
      res.json({ id: info.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  // Consulta de dados por BI/NIF (preenchimento automatico do cadastro)
  

  async function lookupAgtPortal(bi: string) {
    const pageUrl = 'https://portaldocontribuinte.minfin.gov.ao/consultar-nif-do-contribuinte';
    const jar: string[] = [];
    const pickCookies = (res: any) => {
      const set = (typeof res.headers.getSetCookie === 'function')
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
      for (const c of set) {
        const v = String(c || '').split(';')[0].trim();
        if (v) jar.push(v);
      }
    };
    const cookieHeader = () => jar.join('; ');

    const getRes = await fetch(pageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8',
      }
    });
    pickCookies(getRes);
    const html = await getRes.text();

    const viewState = (html.match(/name="javax\.faces\.ViewState"[^>]*value="([^"]*)"/i) || [,''])[1];
    if (!viewState) {
      return { found: false, manual: true, message: 'N?o foi poss?vel iniciar consulta no portal AGT (ViewState). Tente novamente ou preencha manualmente.' };
    }

    const formAction = (html.match(/<form[^>]*id="[^"]*"[^>]*action="([^"]*)"/i) || html.match(/action="([^"]*consultar-nif[^"]*)"/i) || [,''])[1];
    const action = formAction ? new URL(formAction.replace(/&amp;/g, '&'), pageUrl).toString() : pageUrl;

    // discover input/button names from HTML
    const inputName = (html.match(/name="([^"]*txtNIF[^"]*)"/i) || [,'j_id_2x:txtNIFNumber'])[1];
    const formId = (html.match(/id="(j_id_[^"]+)"[^>]*>[\s\S]*?txtNIF/i) || [,'j_id_2x'])[1];
    // try to find the consultar button name
    const btnName = (html.match(/name="([^"]+)"[^>]*[^>]*Consultar/i) || html.match(/name="(j_id_[^"]+)"[^>]*value="Consultar"/i) || [,''])[1];

    const body = new URLSearchParams();
    body.set('javax.faces.partial.ajax', 'true');
    body.set('javax.faces.source', btnName || `${formId}:j_id_34`);
    body.set('javax.faces.partial.execute', formId);
    body.set('javax.faces.partial.render', 'showpanelNIF showpanelNIF2');
    body.set(btnName || `${formId}:j_id_34`, btnName || `${formId}:j_id_34`);
    body.set(formId, formId);
    body.set(inputName, bi);
    body.set(`${formId}_SUBMIT`, '1');
    body.set('javax.faces.ViewState', viewState);

    const postRes = await fetch(action, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Faces-Request': 'partial/ajax',
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/xml, text/xml, */*; q=0.01',
        'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8',
        'Referer': pageUrl,
        'Origin': 'https://portaldocontribuinte.minfin.gov.ao',
        ...(cookieHeader() ? { 'Cookie': cookieHeader() } : {}),
      },
      body
    });
    pickCookies(postRes);
    const text = await postRes.text();

    // Some responses come as XML CDATA with HTML inside
    const decoded = text
      .replace(/<!\[CDATA\[/g, '')
      .replace(/\]\]>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");

    // detect not found
    if (/n[?a]o\s+foi\s+encontrad|inexistente|sem\s+regist|n[?a]o\s+existe/i.test(decoded)) {
      return { found: false, manual: true, message: 'NIF/n? de bilhete n?o encontrado no portal AGT. Preencha os dados manualmente.', raw: decoded.slice(0, 500) };
    }

    // try extract name
    const nomePatterns = [
      /Nome\s*:?\s*<\/[^>]+>\s*<[^>]+>\s*([^<]{3,120})/i,
      /Nome\s+Completo\s*:?\s*<\/[^>]+>\s*<[^>]+>\s*([^<]{3,120})/i,
      /Nome\s*:?\s*([A-Z????????????????][A-Z????????????????\s'.-]{2,120})/i,
      /name="[^"]*nome[^"]*"[^>]*value="([^"]{3,120})"/i,
      /<span[^>]*>([A-Z????????????????][A-Z????????????????\s'.-]{5,120})<\/span>/
    ];
    let nome = '';
    for (const p of nomePatterns) {
      const m = decoded.match(p);
      if (m && m[1]) { nome = m[1].trim(); break; }
    }
    nome = nome.replace(/\s+/g, ' ').trim();

    if (nome && nome.length >= 3) {
      return { found: true, source: 'agt_portal', bi, nif: bi, nome_completo: nome, raw_text: decoded.slice(0, 800) };
    }

    // fallback: return raw snippet for debugging/manual
    return { found: false, manual: true, message: 'Portal AGT consultado, mas n?o foi poss?vel extrair o nome automaticamente. Preencha manualmente.', raw: decoded.slice(0, 800) };
  }

  app.get("/api/lookup/bi/:bi", authenticate, async (req, res) => {
    const raw = String(req.params.bi || "").trim().toUpperCase();
    const bi = normalizeBI(raw);
    const biCheck = validateAngolanBI(bi);
    if (!biCheck.ok) {
      return res.status(400).json({ found: false, error: biCheck.error || "n?mero do bilhete incorrecto" });
    }

    const local = await dbGet("SELECT id, bi, nome_completo, data_nascimento, genero, provincia, municipio, telefone FROM pacientes WHERE bi = ?", [bi]) as any;
    if (local) {
      return res.json({
        found: true,
        source: "local",
        patient_id: local.id,
        bi,
        nif: bi,
        nome_completo: local.nome_completo,
        data_nascimento: local.data_nascimento,
        genero: local.genero,
        provincia: local.provincia || biCheck.provincia || "",
        municipio: local.municipio || "",
        telefone: local.telefone || "",
      });
    }

  // Consulta autom?tica pelo portal p?blico AGT (bot): padr?o quando n?o h? API externa configurada
  const useAgtPortal = env.nifLookupProvider === 'agt_portal'
    || env.nifLookupUrl === 'agt_portal'
    || (!env.nifLookupUrl && (env.nifLookupProvider === 'auto' || !env.nifLookupProvider));
  if (useAgtPortal) {
    try {
      const result = await lookupAgtPortal(bi);
      return res.json(result);
    } catch (err: any) {
      return res.json({
        found: false,
        source: 'agt_portal',
        bi,
        nif: bi,
        manual: true,
        message: 'Falha ao consultar portal AGT. Tente novamente ou preencha manualmente.',
        portal_url: 'https://portaldocontribuinte.minfin.gov.ao/consultar-nif-do-contribuinte'
      });
    }
  }


  // Consulta externa configurada por NIF_LOOKUP_API_URL / NIF_LOOKUP_API_KEY.
  try {
    const url = new URL(env.nifLookupUrl);
    if (env.nifLookupProvider === "query" || url.searchParams.has("bi") || url.searchParams.has("nif")) {
      url.searchParams.set("bi", bi);
      url.searchParams.set("nif", bi);
    } else {
      url.pathname = `${url.pathname.replace(/\/$/, "")}/${encodeURIComponent(bi)}`;
    }

    const headers: Record<string, string> = { Accept: "application/json" };
    if (env.nifLookupApiKey) {
      headers.Authorization = `Bearer ${env.nifLookupApiKey}`;
      headers["X-API-Key"] = env.nifLookupApiKey;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), env.nifLookupTimeoutMs);
    const response = await fetch(url, { headers, signal: controller.signal });
    clearTimeout(timeout);

    if (!response.ok) {
      return res.json({ found: false, source: "external", bi, nif: bi, manual: true, message: "Consulta NIF/AGT indispon?vel. Preencha os dados manualmente." });
    }

    const payload = await response.json().catch(() => ({} as any));
    const root = (payload && typeof payload === "object") ? payload as any : {};
    const record = (root.data && typeof root.data === "object") ? root.data : (root.result && typeof root.result === "object" ? root.result : root);

    const fullName = String(record.nome || record.name || record.full_name || record.nome_completo || [record.first_name, record.middle_name, record.last_name].filter(Boolean).join(" ") || "").trim();
    const birth = String(record.data_nascimento || record.birth_date || record.birthDate || record.dataNascimento || "").slice(0, 10);
    const genderRaw = String(record.sexo || record.gender || record.genero || "").trim().toLowerCase();
    const genero = genderRaw.startsWith("m") ? "M" : genderRaw.startsWith("f") ? "F" : "";
    const provincia = String(record.provincia || record.province || biCheck.provincia || '' || "").trim();
    const municipio = String(record.municipio || record.municipality || record.localidade || "").trim();
    const telefone = String(record.telefone || record.phone || record.mobile || "").trim();

    const found = Boolean(fullName || birth || genero || municipio || telefone);
    return res.json({
      found,
      source: "external",
      bi,
      nif: bi,
      nome_completo: fullName,
      data_nascimento: birth,
      genero,
      provincia: provincia || biCheck.provincia || "",
      municipio,
      telefone,
      manual: !found,
      message: found ? "Dados obtidos pelo servi?o NIF configurado." : "NIF n?o encontrado no servi?o configurado. Preencha manualmente.",
    });
  } catch (err: any) {
    return res.json({ found: false, source: "external", bi, nif: bi, manual: true, message: "Falha na consulta NIF/AGT. Preencha os dados manualmente." });
  }
});

app.get("/api/pacientes", authenticate, async (req, res) => {
    const q = req.query.q as string;
    let patients;
    if (q) {
      patients = await dbAll("SELECT * FROM pacientes WHERE nome LIKE ? OR numero_identificacao LIKE ?", [`%${q}%`, `%${q}%`]);
    } else {
      patients = await dbAll("SELECT * FROM pacientes ORDER BY criado_em DESC LIMIT 50");
    }
    res.json(patients);
  });

  app.post("/api/pacientes", authenticate, async (req, res) => {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const data_nascimento = b.data_nascimento;
    const sexo = b.sexo;
    const gravida = normalizeBool(b.gravida);
    const data_parto = b.data_parto || null;
    const localidade = b.localidade ? String(b.localidade).trim() : null;
    const provincia = b.provincia ? String(b.provincia).trim() : null;
    const contacto_responsavel = b.contacto_responsavel ? String(b.contacto_responsavel).trim() : null;
    const numero_identificacao = b.numero_identificacao ? normalizeBI(b.numero_identificacao) : null;
    const validationError = validatePatientData({ nome, data_nascimento, sexo, gravida, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao });
    if (validationError) return res.status(400).json({ error: validationError });
    const age = getAgeInfo(String(data_nascimento));
    const mulher_idade_fertil = (sexo === 'F' && age.years >= 10 && age.years <= 49) ? 1 : 0;
    const gravidaFinal = (sexo === 'F' && age.years >= 10 && age.years <= 60 && gravida) ? 1 : 0;
    try {
      const info = await dbRun(`
        INSERT INTO pacientes (nome, data_nascimento, sexo, gravida, mulher_idade_fertil, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [nome, data_nascimento, sexo, gravidaFinal, mulher_idade_fertil, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao]);
      await logAction((req as any).user?.id || 1, "CREATE", "pacientes", Number(info.lastInsertRowid), `Cadastrou paciente: ${nome}`);
      res.json({ id: info.lastInsertRowid, success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe um paciente com este numero de identificacao.' });
      res.status(400).json({ error: msg || 'Erro ao cadastrar paciente.' });
    }
  });

  app.put("/api/pacientes/:id", authenticate, async (req, res) => {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const data_nascimento = b.data_nascimento;
    const sexo = b.sexo;
    const gravida = normalizeBool(b.gravida);
    const data_parto = b.data_parto || null;
    const localidade = b.localidade ? String(b.localidade).trim() : null;
    const provincia = b.provincia ? String(b.provincia).trim() : null;
    const contacto_responsavel = b.contacto_responsavel ? String(b.contacto_responsavel).trim() : null;
    const numero_identificacao = b.numero_identificacao ? normalizeBI(b.numero_identificacao) : null;
    const validationError = validatePatientData({ nome, data_nascimento, sexo, gravida, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao });
    if (validationError) return res.status(400).json({ error: validationError });
    const age = getAgeInfo(String(data_nascimento));
    const mulher_idade_fertil = (sexo === 'F' && age.years >= 10 && age.years <= 49) ? 1 : 0;
    const gravidaFinal = (sexo === 'F' && age.years >= 10 && age.years <= 60 && gravida) ? 1 : 0;
    try {
      const existing = await dbGet("SELECT id FROM pacientes WHERE id = ?", [req.params.id]) as any;
      if (!existing) return res.status(404).json({ error: 'Paciente nao encontrado.' });
      await dbRun(`
        UPDATE pacientes SET nome = ?, data_nascimento = ?, sexo = ?, gravida = ?, mulher_idade_fertil = ?, data_parto = ?, localidade = ?, provincia = ?, contacto_responsavel = ?, numero_identificacao = ?
        WHERE id = ?
      `, [nome, data_nascimento, sexo, gravidaFinal, mulher_idade_fertil, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao, req.params.id]);
      await logAction((req as any).user?.id || 1, "UPDATE", "pacientes", Number(req.params.id), `Atualizou dados do paciente: ${nome}`);
      res.json({ success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe um paciente com este numero de identificacao.' });
      res.status(400).json({ error: msg || 'Erro ao atualizar paciente.' });
    }
  });

  app.delete("/api/pacientes/:id", authenticate, async (req, res) => {
    try {
      await dbRun("DELETE FROM pacientes WHERE id = ?", [req.params.id]);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.get("/api/pacientes/:id", authenticate, async (req, res) => {
    const patient = await dbGet("SELECT * FROM pacientes WHERE id = ?", [req.params.id]);
    const history = await dbAll(`
      SELECT a.*, v.nome as vacina_nome, v.grupo_alvo as vacina_grupo,
             v.total_doses_esquema as vacina_total_doses,
             f.lote as lote, u.nome_completo as responsavel_nome
      FROM administracoes a 
      JOIN vacinas v ON a.vacina_id = v.id 
      LEFT JOIN frascos_stock f ON a.frasco_id = f.id
      LEFT JOIN users u ON a.user_id = u.id
      WHERE a.paciente_id = ?
      ORDER BY a.data_administracao DESC, a.id DESC
    `, [req.params.id]);
    res.json({ ...(patient as any || {}), history });
  });

  // Vaccines API
  app.get("/api/vacinas", authenticate, async (req, res) => {
    const vaccines = await dbAll("SELECT * FROM vacinas ORDER BY nome ASC");
    res.json(vaccines);
  });

  app.post("/api/vacinas", authenticate, requireAdmin, async (req, res) => {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const doses_por_frasco = Number(b.doses_por_frasco);
    const prazo_uso_horas = Number(b.prazo_uso_horas);
    const grupo_alvo = String(b.grupo_alvo || '').trim().toLowerCase();
    const total_doses_esquema = Number(b.total_doses_esquema || 1);
    const idade_minima_meses = b.idade_minima_meses === '' || b.idade_minima_meses === null || b.idade_minima_meses === undefined ? null : Number(b.idade_minima_meses);
    const idade_maxima_meses = b.idade_maxima_meses === '' || b.idade_maxima_meses === null || b.idade_maxima_meses === undefined ? null : Number(b.idade_maxima_meses);
    const gruposValidos = ['crianca','mif','gravida','adulto','hpv','geral'];
    if (nome.length < 2) return res.status(400).json({ error: 'Nome da vacina e obrigatorio.' });
    if (!Number.isInteger(doses_por_frasco) || doses_por_frasco <= 0 || doses_por_frasco > 100) return res.status(400).json({ error: 'Doses por frasco invalidas.' });
    if (!Number.isInteger(prazo_uso_horas) || prazo_uso_horas <= 0 || prazo_uso_horas > 720) return res.status(400).json({ error: 'Prazo de uso invalido.' });
    if (!gruposValidos.includes(grupo_alvo)) return res.status(400).json({ error: 'Grupo alvo invalido.' });
    if (!Number.isInteger(total_doses_esquema) || total_doses_esquema <= 0 || total_doses_esquema > 20) return res.status(400).json({ error: 'Total de doses do esquema invalido.' });
    if (idade_minima_meses !== null && (!Number.isInteger(idade_minima_meses) || idade_minima_meses < 0)) return res.status(400).json({ error: 'Idade minima invalida.' });
    if (idade_maxima_meses !== null && (!Number.isInteger(idade_maxima_meses) || idade_maxima_meses < 0)) return res.status(400).json({ error: 'Idade maxima invalida.' });
    if (idade_minima_meses !== null && idade_maxima_meses !== null && idade_minima_meses > idade_maxima_meses) return res.status(400).json({ error: 'Idade minima nao pode ser maior que idade maxima.' });
    try {
      const info = await dbRun(`
        INSERT INTO vacinas (nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses]);
      res.json({ id: info.lastInsertRowid, success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe uma vacina com este nome.' });
      res.status(400).json({ error: msg || 'Erro ao cadastrar vacina.' });
    }
  });

  app.put("/api/vacinas/:id", authenticate, requireAdmin, async (req, res) => {
    const b = req.body || {};
    const nome = String(b.nome || '').trim();
    const doses_por_frasco = Number(b.doses_por_frasco);
    const prazo_uso_horas = Number(b.prazo_uso_horas);
    const grupo_alvo = String(b.grupo_alvo || '').trim().toLowerCase();
    const total_doses_esquema = Number(b.total_doses_esquema || 1);
    const idade_minima_meses = b.idade_minima_meses === '' || b.idade_minima_meses === null || b.idade_minima_meses === undefined ? null : Number(b.idade_minima_meses);
    const idade_maxima_meses = b.idade_maxima_meses === '' || b.idade_maxima_meses === null || b.idade_maxima_meses === undefined ? null : Number(b.idade_maxima_meses);
    const gruposValidos = ['crianca','mif','gravida','adulto','hpv','geral'];
    if (nome.length < 2) return res.status(400).json({ error: 'Nome da vacina e obrigatorio.' });
    if (!Number.isInteger(doses_por_frasco) || doses_por_frasco <= 0 || doses_por_frasco > 100) return res.status(400).json({ error: 'Doses por frasco invalidas.' });
    if (!Number.isInteger(prazo_uso_horas) || prazo_uso_horas <= 0 || prazo_uso_horas > 720) return res.status(400).json({ error: 'Prazo de uso invalido.' });
    if (!gruposValidos.includes(grupo_alvo)) return res.status(400).json({ error: 'Grupo alvo invalido.' });
    if (!Number.isInteger(total_doses_esquema) || total_doses_esquema <= 0 || total_doses_esquema > 20) return res.status(400).json({ error: 'Total de doses do esquema invalido.' });
    if (idade_minima_meses !== null && (!Number.isInteger(idade_minima_meses) || idade_minima_meses < 0)) return res.status(400).json({ error: 'Idade minima invalida.' });
    if (idade_maxima_meses !== null && (!Number.isInteger(idade_maxima_meses) || idade_maxima_meses < 0)) return res.status(400).json({ error: 'Idade maxima invalida.' });
    if (idade_minima_meses !== null && idade_maxima_meses !== null && idade_minima_meses > idade_maxima_meses) return res.status(400).json({ error: 'Idade minima nao pode ser maior que idade maxima.' });
    try {
      const exists = await dbGet("SELECT id FROM vacinas WHERE id = ?", [req.params.id]);
      if (!exists) return res.status(404).json({ error: 'Vacina nao encontrada.' });
      await dbRun(`
        UPDATE vacinas SET nome = ?, doses_por_frasco = ?, prazo_uso_horas = ?, grupo_alvo = ?, total_doses_esquema = ?, idade_minima_meses = ?, idade_maxima_meses = ?
        WHERE id = ?
      `, [nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses, req.params.id]);
      res.json({ success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe uma vacina com este nome.' });
      res.status(400).json({ error: msg || 'Erro ao atualizar vacina.' });
    }
  });

  app.delete("/api/vacinas/:id", authenticate, requireAdmin, async (req, res) => {
    try {
      await dbRun("DELETE FROM vacinas WHERE id = ?", [req.params.id]);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.get("/api/stock", authenticate, async (req, res) => {
    const stock = await dbAll(`
      SELECT v.nome as vacina_nome, v.id as vacina_id, 
             SUM(CASE WHEN f.estado = 'disponivel' THEN 1 ELSE 0 END) as frascos_disponiveis,
             SUM(CASE WHEN f.estado = 'aberto' THEN 1 ELSE 0 END) as frascos_abertos,
             SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN f.doses_restantes ELSE 0 END) as total_doses,
             MIN(CASE WHEN f.estado = 'disponivel' THEN f.validade ELSE NULL END) as validade_proxima
      FROM vacinas v
      LEFT JOIN frascos_stock f ON v.id = f.vacina_id
      GROUP BY v.id
    `);
    res.json(stock);
  });

  app.get("/api/stock/abertos", authenticate, async (req, res) => {
    const abertos = await dbAll(`
      SELECT f.*, v.nome as vacina_nome, v.prazo_uso_horas
      FROM frascos_stock f
      JOIN vacinas v ON f.vacina_id = v.id
      WHERE f.estado = 'aberto' AND f.doses_restantes > 0
      ORDER BY f.data_expiracao_uso ASC
    `);
    res.json(abertos);
  });

  app.post("/api/stock/entrada", authenticate, async (req, res) => {
    const { vacina_id, lote, validade, quantidade } = req.body || {};
    try {
      if (!vacina_id) return res.status(400).json({ error: "Selecione a vacina." });
      if (!lote || String(lote).trim().length < 2) return res.status(400).json({ error: "Lote e obrigatorio (minimo 2 caracteres)." });
      if (!validade) return res.status(400).json({ error: "Data de validade e obrigatoria." });
      const qty = Number(quantidade);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 10000) return res.status(400).json({ error: "Quantidade de frascos invalida (1-10000)." });
      const validadeDate = new Date(validade);
      if (isNaN(validadeDate.getTime())) return res.status(400).json({ error: "Data de validade invalida." });
      const today = new Date(); today.setHours(0,0,0,0);
      const valOnly = new Date(validadeDate); valOnly.setHours(0,0,0,0);
      if (valOnly < today) return res.status(400).json({ error: "Nao e permitido registar stock com validade vencida." });

      const vaccine = await dbGet("SELECT id, doses_por_frasco, nome FROM vacinas WHERE id = ?", [vacina_id]) as any;
      if (!vaccine) return res.status(404).json({ error: "Vacina nao encontrada." });
      
      const totalDoses = qty * Number(vaccine.doses_por_frasco || 1);
      const info = await dbRun(`
        INSERT INTO frascos_stock (vacina_id, lote, validade, doses_restantes, quantidade_original, estado)
        VALUES (?, ?, ?, ?, ?, 'disponivel')
      `, [vacina_id, String(lote).trim(), validade, totalDoses, totalDoses]);
      
      await logAction((req as any).user?.id || 1, "STOCK_ENTRY", "frascos_stock", Number(info.lastInsertRowid), `Entrada de ${qty} frascos de ${vaccine.nome} (Lote: ${String(lote).trim()})`);
      res.json({ success: true, id: info.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao registar entrada de stock.' });
    }
  });

  app.get("/api/stock/history", authenticate, async (req, res) => {
    const history = await dbAll(`
      SELECT f.*, v.nome as vacina_nome 
      FROM frascos_stock f 
      JOIN vacinas v ON f.vacina_id = v.id 
      ORDER BY f.data_entrada DESC 
      LIMIT 100
    `);
    res.json(history);
  });

  app.delete("/api/stock/:id", authenticate, async (req, res) => {
    try {
      await dbRun("DELETE FROM frascos_stock WHERE id = ?", [req.params.id]);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: "Não é possível eliminar um frasco com administrações registadas." });
    }
  });

  app.put("/api/stock/:id", authenticate, async (req, res) => {
    try {
      const { lote, validade, doses_restantes, estado } = req.body;
      await dbRun(`
        UPDATE frascos_stock 
        SET lote = ?, validade = ?, doses_restantes = ?, estado = ?
        WHERE id = ?
      `, [lote, validade, doses_restantes, estado, req.params.id]);
      res.json({ success: true });
    } catch (e: any) {
      console.error("Stock Update Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/stock/seed-2026", authenticate, requireAdmin, async (req, res) => {
    try {
      const { userId } = req.body as any;
      const vaccines = await dbAll("SELECT * FROM vacinas") as any[];
      const validade = `${new Date().getFullYear() + 1}-12-31`;
      await dbTransaction(async () => {
        for (const v of vaccines) {
          for (let i = 0; i < 5; i++) {
            await dbRun(
              `INSERT INTO frascos_stock (vacina_id, lote, validade, doses_restantes, quantidade_original, estado)
               VALUES (?, ?, ?, ?, ?, 'disponivel')`,
              [v.id, `${String(v.nome || 'VAC').substring(0,3)}-${String(new Date().getFullYear()).slice(-2)}`, validade, v.doses_por_frasco, v.doses_por_frasco]
            );
          }
        }
      });
      await logAction(Number(userId || 1), "STOCK_BATCH_SEED", "vacinas", null, `Carga inicial de stock (5 frascos de cada, validade ${validade})`);
      res.json({ success: true, message: `Stock inicial carregado com sucesso (5 frascos de cada vacina, validade ${validade}).` });
    } catch (e: any) {
      console.error("Stock Batch Seed Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/stock/waste", authenticate, async (req, res) => {
    try {
      const { frasco_id, quantidade_perdida, motivo, userId } = req.body;
      
      // 1. Get vial info
      const vial = await dbGet("SELECT * FROM frascos_stock WHERE id = ?", [frasco_id]) as any;
      if (!vial) return res.status(404).json({ error: "Frasco não encontrado" });

      // 2. Insert into desperdicio
      await dbRun(`
        INSERT INTO desperdicio (frasco_id, doses_desperdicadas, motivo)
        VALUES (?, ?, ?)
      `, [frasco_id, quantidade_perdida, motivo]);

      // 3. Update vial
      const newDoses = Math.max(0, vial.doses_restantes - quantidade_perdida);
      await dbRun(`
        UPDATE frascos_stock 
        SET doses_restantes = ?, estado = ? 
        WHERE id = ?
      `, [newDoses, newDoses === 0 ? 'consumido' : vial.estado, frasco_id]);

      await logAction(Number(userId || 1), "STOCK_WASTE", "frascos_stock", frasco_id, `Perda de ${quantidade_perdida} doses por ${motivo}`);
      res.json({ success: true });
    } catch (e: any) {
      console.error("Waste Registration Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Administration API
  app.post("/api/administrar", authenticate, async (req, res) => {
    const { paciente_id, vacina_id, observacoes } = req.body || {};
    if (!paciente_id || !vacina_id) return res.status(400).json({ error: "Paciente e vacina sao obrigatorios." });

    const patient = await dbGet("SELECT * FROM pacientes WHERE id = ?", [paciente_id]) as any;
    if (!patient) return res.status(404).json({ error: "Paciente nao encontrado." });

    const vaccine = await dbGet("SELECT * FROM vacinas WHERE id = ?", [vacina_id]) as any;
    if (!vaccine) return res.status(404).json({ error: "Vacina nao encontrada." });

    const age = getAgeInfo(patient.data_nascimento);
    const totalMonths = age.totalMonths;
    const years = age.years;
    const dosesTakenRow = await dbGet("SELECT COUNT(*) as count FROM administracoes WHERE paciente_id = ? AND vacina_id = ?", [paciente_id, vacina_id]) as any;
    const dosesTakenCount = dosesTakenRow?.count || 0;
    const gravida = normalizeBool(patient.gravida);
    const nomeVacina = normalizeText(vaccine.nome);
    const grupo = normalizeText(vaccine.grupo_alvo);

    // Regras de negocio obrigatorias (estritas)
    const vacinaGravida = grupo === 'gravida' || nomeVacina.includes('gravida');
    if (vacinaGravida) {
      if (patient.sexo !== 'F') return res.status(400).json({ error: "Regra de negocio: paciente masculino nao pode receber vacina de gravida." });
      if (years < 10) return res.status(400).json({ error: "Regra de negocio: crianca nao pode receber vacina de gravida." });
      if (!gravida) return res.status(400).json({ error: "Regra de negocio: esta vacina e indicada apenas para gestantes." });
    }

    if (grupo === 'mif') {
      if (patient.sexo !== 'F') return res.status(400).json({ error: "Regra de negocio: paciente masculino nao pode receber vacina destinada a Mulher em Idade Fertil/gestante." });
      if (years < 10) return res.status(400).json({ error: "Regra de negocio: crianca nao pode receber vacina destinada a Mulher em Idade Fertil/gestante." });
      if (years < 15) return res.status(400).json({ error: "Regra de negocio: vacina MIF permitida apenas a partir de 15 anos (conforme protocolo)." });
    }

    // Bloqueio extra por nome comum (seguranca)
    if ((nomeVacina.includes('tetan') || nomeVacina.includes('tt') || nomeVacina.includes('td')) && grupo === 'mif' && patient.sexo !== 'F') {
      return res.status(400).json({ error: "Regra de negocio: vacina TT/TD (MIF) nao pode ser administrada a paciente masculino." });
    }

    // Regras por vacina/faixa etaria
    if (nomeVacina === 'bcg' && years >= 1) return res.status(400).json({ error: "BCG bloqueada para idade >= 1 ano." });
    if (nomeVacina.includes('rota') || nomeVacina.includes('retra')) {
      if (dosesTakenCount === 0 && totalMonths > 4) return res.status(400).json({ error: "Regra de negocio: 1.a dose de Rotavirus nao pode ser administrada depois dos 4 meses." });
      if (dosesTakenCount > 0 && totalMonths > 7) return res.status(400).json({ error: "Regra de negocio: 2.a dose de Rotavirus nao pode ser administrada depois dos 7 meses." });
    }
    if ((nomeVacina.includes('penta') || nomeVacina.includes('pneumo')) && dosesTakenCount === 0 && years >= 2) return res.status(400).json({ error: "Vacina bloqueada para inicio apos 2 anos." });
    if (nomeVacina.includes('vitamina') && totalMonths < 6) return res.status(400).json({ error: "Vitamina A bloqueada para idade < 6 meses." });
    if (vaccine.idade_minima_meses !== null && vaccine.idade_minima_meses !== undefined && totalMonths < Number(vaccine.idade_minima_meses)) {
      return res.status(400).json({ error: `Idade minima para esta vacina e ${vaccine.idade_minima_meses} meses.` });
    }
    if (vaccine.idade_maxima_meses !== null && vaccine.idade_maxima_meses !== undefined && totalMonths > Number(vaccine.idade_maxima_meses)) {
      return res.status(400).json({ error: `Idade maxima para esta vacina e ${vaccine.idade_maxima_meses} meses.` });
    }
    if (dosesTakenCount >= Number(vaccine.total_doses_esquema || 1)) {
      return res.status(400).json({ error: "Esquema vacinal desta vacina ja esta completo para este paciente." });
    }

    // Anti-duplicidade no mesmo dia para mesma vacina
    const sameDay = await dbGet("SELECT id FROM administracoes WHERE paciente_id = ? AND vacina_id = ? AND data_administracao = date('now','localtime') LIMIT 1", [paciente_id, vacina_id]) as any;
    if (sameDay) return res.status(400).json({ error: "Esta vacina ja foi registada para este paciente hoje." });

    // Encontrar frasco aberto valido (FIFO) ou disponivel
    let vial = await dbGet(`
      SELECT * FROM frascos_stock 
      WHERE vacina_id = ? AND estado = 'aberto' AND doses_restantes > 0 AND (data_expiracao_uso IS NULL OR datetime(data_expiracao_uso) > datetime('now', 'localtime'))
      ORDER BY datetime(data_abertura) ASC LIMIT 1
    `, [vacina_id]) as any;

    if (!vial) {
      vial = await dbGet(`
        SELECT * FROM frascos_stock 
        WHERE vacina_id = ? AND estado = 'disponivel' AND date(validade) >= date('now', 'localtime') AND doses_restantes > 0
        ORDER BY date(validade) ASC, id ASC LIMIT 1
      `, [vacina_id]) as any;

      if (vial) {
        const prazoHoras = Number(vaccine.prazo_uso_horas || 6);
        await dbRun(`
          UPDATE frascos_stock 
          SET estado = 'aberto', data_abertura = datetime('now', 'localtime'), data_expiracao_uso = datetime('now', 'localtime', '+' || ? || ' hours')
          WHERE id = ?
        `, [prazoHoras, vial.id]);
        vial.estado = 'aberto';
      }
    }

    if (!vial) return res.status(400).json({ error: "Sem stock disponivel/valido para esta vacina." });

    const result = await dbTransaction(async () => {
      const current = await dbGet("SELECT id, doses_restantes, estado FROM frascos_stock WHERE id = ?", [vial.id]) as any;
      if (!current || current.doses_restantes <= 0 || (current.estado !== 'aberto' && current.estado !== 'disponivel')) {
        throw new Error("Frasco invalido para administracao.");
      }
      await dbRun("UPDATE frascos_stock SET doses_restantes = doses_restantes - 1 WHERE id = ?", [vial.id]);
      const updated = await dbGet("SELECT doses_restantes FROM frascos_stock WHERE id = ?", [vial.id]) as any;
      if (updated.doses_restantes === 0) {
        await dbRun("UPDATE frascos_stock SET estado = 'consumido', doses_restantes = 0 WHERE id = ?", [vial.id]);
      } else {
        await dbRun("UPDATE frascos_stock SET estado = 'aberto' WHERE id = ?", [vial.id]);
      }

      const info = await dbRun(`
        INSERT INTO administracoes (paciente_id, vacina_id, frasco_id, user_id, numero_dose, observacoes)
        VALUES (?, ?, ?, ?, ?, ?)
            `, [paciente_id, vacina_id, vial.id, (req as any).user?.id || null, dosesTakenCount + 1, (observacoes || null) as any]);

      const finalVial = await dbGet("SELECT doses_restantes FROM frascos_stock WHERE id = ?", [vial.id]) as any;
      return { adminId: info.lastInsertRowid, remaining: finalVial?.doses_restantes ?? 0 };
    });;

    await logAction((req as any).user?.id || 1, "ADMINISTER_VACCINE", "administracoes", Number(result.adminId), `Vacinou paciente ${patient.nome} com ${vaccine.nome}`);
    res.json({ 
      success: true, 
      id: result.adminId, 
      message: "Vacina administrada com sucesso.",
      dosage_info: { remaining: result.remaining }
    });
  });

  app.get("/api/dashboard/recent", authenticate, async (req, res) => {
    try {
      const rows = await dbAll(`
        SELECT a.id, a.paciente_id, a.vacina_id, a.numero_dose,
               a.data_administracao, a.hora_administracao,
               p.nome as paciente_nome, v.nome as vacina_nome
        FROM administracoes a
        LEFT JOIN pacientes p ON a.paciente_id = p.id
        LEFT JOIN vacinas v ON a.vacina_id = v.id
        WHERE a.data_administracao = date('now','localtime')
        ORDER BY a.hora_administracao DESC, a.id DESC
        LIMIT 15
      `);
      res.json(rows);
    } catch (e: any) {
      res.status(500).json({ error: e.message || 'Erro ao carregar vacinacoes recentes.' });
    }
  });

  // Alertas calculados no servidor (stock baixo, frascos a expirar/abertos expirados)
  app.get("/api/alerts", authenticate, async (req, res) => {
    try {
      const alerts: any[] = [];
      const now = new Date().toISOString();

      const stock = await dbAll(`
        SELECT v.id, v.nome,
               COALESCE(SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN f.doses_restantes ELSE 0 END), 0) as doses,
               COALESCE(SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN 1 ELSE 0 END), 0) as frascos
        FROM vacinas v
        LEFT JOIN frascos_stock f ON f.vacina_id = v.id
        GROUP BY v.id
      `) as any[];

      for (const item of stock) {
        if (Number(item.doses) === 0) {
          alerts.push({
            id: `stock-zero-${item.id}`,
            level: 'URGENTE',
            type: 'Sem stock',
            message: `${item.nome} — sem doses disponiveis. Efectue novo pedido.`,
            color: 'danger',
            createdAt: now,
          });
        } else if (Number(item.doses) <= 10) {
          alerts.push({
            id: `stock-low-${item.id}`,
            level: 'ATENCAO',
            type: 'Stock baixo',
            message: `${item.nome} — apenas ${item.doses} dose(s) em stock.`,
            color: 'warning',
            createdAt: now,
          });
        }
      }

      const expiring = await dbAll(`
        SELECT f.id, f.lote, f.validade, v.nome as vacina_nome
        FROM frascos_stock f
        JOIN vacinas v ON f.vacina_id = v.id
        WHERE f.estado = 'disponivel'
          AND date(f.validade) >= date('now','localtime')
          AND date(f.validade) <= date('now','localtime','+30 day')
        ORDER BY date(f.validade) ASC
        LIMIT 20
      `) as any[];

      for (const v of expiring) {
        const dias = Math.max(0, Math.ceil((new Date(v.validade).getTime() - Date.now()) / 86400000));
        alerts.push({
          id: `vial-exp-${v.id}`,
          level: dias <= 7 ? 'URGENTE' : 'ATENCAO',
          type: 'Validade proxima',
          message: `${v.vacina_nome} — lote ${v.lote} expira em ${dias} dia(s) (${v.validade}).`,
          color: dias <= 7 ? 'danger' : 'warning',
          createdAt: now,
        });
      }

      const expiredOpen = await dbAll(`
        SELECT f.id, f.lote, f.data_expiracao_uso, v.nome as vacina_nome
        FROM frascos_stock f
        JOIN vacinas v ON f.vacina_id = v.id
        WHERE f.estado = 'aberto' AND f.doses_restantes > 0
          AND f.data_expiracao_uso IS NOT NULL
          AND datetime(f.data_expiracao_uso) <= datetime('now','localtime')
        LIMIT 20
      `) as any[];

      for (const v of expiredOpen) {
        alerts.push({
          id: `vial-open-exp-${v.id}`,
          level: 'URGENTE',
          type: 'Frasco aberto expirado',
          message: `${v.vacina_nome} — lote ${v.lote} passou do prazo de uso. Registar desperdicio.`,
          color: 'danger',
          createdAt: now,
        });
      }

      const stats = {
        dosesHoje: (await dbGet("SELECT COUNT(*) as c FROM administracoes WHERE data_administracao = date('now','localtime')") as any)?.c || 0,
        pacientes: (await dbGet("SELECT COUNT(*) as c FROM pacientes") as any)?.c || 0,
      };
      alerts.push({
        id: 'summary-today',
        level: 'INFO',
        type: 'Resumo do dia',
        message: `${stats.dosesHoje} dose(s) administrada(s) hoje · ${stats.pacientes} paciente(s) cadastrado(s).`,
        color: 'primary',
        createdAt: now,
      });

      res.json({ alerts, generatedAt: now, nextCheckMinutes: 0 });
    } catch (e: any) {
      res.status(500).json({ error: e.message || 'Erro ao calcular alertas.' });
    }
  });

  app.get("/api/dashboard/stats", authenticate, async (req, res) => {
    try {
      const dosesHoje = await dbGet("SELECT COUNT(*) as count FROM administracoes WHERE data_administracao = date('now', 'localtime')") as any;
      const pacientesHoje = await dbGet("SELECT COUNT(DISTINCT paciente_id) as count FROM administracoes WHERE data_administracao = date('now', 'localtime')") as any;
      const frascosAbertos = await dbGet("SELECT COUNT(*) as count FROM frascos_stock WHERE estado = 'aberto' AND doses_restantes > 0") as any;
      
      const stockBaixo = await dbGet(`
        SELECT COUNT(*) as count FROM (
          SELECT v.id,
                 COALESCE(SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN f.doses_restantes ELSE 0 END), 0) as doses
          FROM vacinas v
          LEFT JOIN frascos_stock f ON f.vacina_id = v.id
          GROUP BY v.id
          HAVING doses < 10
        )
      `) as any;

      const totalDoses = await dbGet("SELECT SUM(doses_restantes) as count FROM frascos_stock WHERE estado IN ('disponivel', 'aberto')") as any;
      
      res.json({
        dosesHoje: dosesHoje?.count || 0,
        pacientesHoje: pacientesHoje?.count || 0,
        frascosAbertos: frascosAbertos?.count || 0,
        alertasPendentes: stockBaixo?.count || 0,
        totalDosesDisponiveis: totalDoses?.count || 0
      });
    } catch (e: any) {
      console.error("Dashboard Stats Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Reports API
  // Daily vaccinations report
  app.get("/api/reports/daily", authenticate, async (req, res) => {
    try {
      const today = new Date().toISOString().split('T')[0];
      const vaccinations = await dbAll(`
        SELECT a.id, a.paciente_id, a.data_administracao, a.hora_administracao, a.numero_dose, a.observacoes,
               p.nome as paciente_nome, p.numero_identificacao,
               v.nome as vacina_nome,
               u.nome_completo as enfermeiro_nome
        FROM administracoes a
        LEFT JOIN pacientes p ON a.paciente_id = p.id
        LEFT JOIN vacinas v ON a.vacina_id = v.id
        LEFT JOIN users u ON a.user_id = u.id
        WHERE date(a.data_administracao) = date(?)
        ORDER BY a.hora_administracao DESC
      `, [today]);
      res.json(vaccinations);
    } catch (e: any) {
      console.error("Daily Report Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Monthly vaccinations report
  app.get("/api/reports/monthly", authenticate, async (req, res) => {
    try {
      const firstDayOfMonth = new Date();
      firstDayOfMonth.setDate(1);
      const monthStart = firstDayOfMonth.toISOString().split('T')[0];
      
      const vaccinations = await dbAll(`
        SELECT a.id, a.paciente_id, a.data_administracao, a.hora_administracao, a.numero_dose, a.observacoes,
               p.nome as paciente_nome, p.numero_identificacao,
               v.nome as vacina_nome,
               u.nome_completo as enfermeiro_nome
        FROM administracoes a
        LEFT JOIN pacientes p ON a.paciente_id = p.id
        LEFT JOIN vacinas v ON a.vacina_id = v.id
        LEFT JOIN users u ON a.user_id = u.id
        WHERE date(a.data_administracao) >= date(?)
        ORDER BY a.data_administracao DESC, a.hora_administracao DESC
      `, [monthStart]);
      res.json(vaccinations);
    } catch (e: any) {
      console.error("Monthly Report Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Patient history report
  app.get("/api/reports/patient-history/:patientId", authenticate, async (req, res) => {
    const history = await dbAll(`
      SELECT a.id, a.paciente_id, a.data_administracao, a.hora_administracao, a.numero_dose, a.observacoes,
             v.nome as vacina_nome, v.grupo_alvo,
             u.nome_completo as enfermeiro_nome
      FROM administracoes a
      LEFT JOIN pacientes p ON a.paciente_id = p.id
      LEFT JOIN vacinas v ON a.vacina_id = v.id
      LEFT JOIN users u ON a.user_id = u.id
      WHERE a.paciente_id = ?
      ORDER BY a.data_administracao DESC, a.hora_administracao DESC
    `, [req.params.patientId]);
    res.json(history);
  });

  // Waste report (expired/damaged vaccines)
  app.get("/api/reports/waste", authenticate, async (req, res) => {
    const waste = await dbAll(`
      SELECT d.id, d.doses_desperdicadas, d.motivo, d.data_registo,
             fs.lote, v.nome as vacina_nome
      FROM desperdicio d
      JOIN frascos_stock fs ON d.frasco_id = fs.id
      JOIN vacinas v ON fs.vacina_id = v.id
      ORDER BY d.data_registo DESC
    `);
    res.json(waste);
  });

  // Coverage report (vaccinations by target group)
  app.get("/api/reports/coverage", authenticate, async (req, res) => {
    try {
      const coverage = await dbAll(`
        SELECT v.grupo_alvo, 
               COUNT(DISTINCT a.paciente_id) as total_vacinados,
               (SELECT COUNT(*) FROM pacientes) as total_pacientes,
               COUNT(*) as total_doses
        FROM administracoes a
        LEFT JOIN vacinas v ON a.vacina_id = v.id
        GROUP BY v.grupo_alvo
      `);
      res.json(coverage);
    } catch (e: any) {
      console.error("Coverage Report Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Backup API
  app.get("/api/system/backup", authenticate, requireAdmin, async (req, res) => {
    return res.status(400).json({ error: "Backup autom?tico dispon?vel apenas no modo SQLite local. No PostgreSQL use o backup do Render/Neon." });
  });

  app.get("/", async (_req, res) => {
    res.json({ ok: true, service: "Vacina Ja API", health: "/api/health" });
  });

  // 0.0.0.0 e obrigatorio para funcionar em Render/containers.
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Vacina Ja API running on port ${PORT} (${env.nodeEnv})`);
  });
}


startServer();
