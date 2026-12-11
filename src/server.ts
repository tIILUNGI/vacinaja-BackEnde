import express from "express";
import Database from "better-sqlite3";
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
const db = new Database(path.resolve(env.databasePath));
db.pragma('journal_mode = WAL'); // Better performance for concurrent reads/writes

// Initialize database schema with professional constraints and indices
db.exec(`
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
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() as any;
  const sql = String(row?.sql || '');
  if (sql.includes("CHECK(role IN ('admin', 'enfermeiro'))")) {
    db.exec(`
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
  try { db.exec('ROLLBACK'); } catch {}
  console.error('Migracao users falhou:', e);
}
const ensureColumn = (table: string, column: string, definition: string) => {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
};
ensureColumn('pacientes', 'provincia', 'TEXT');

// Seed initial data
const seedData = () => {
  const userCount = db.prepare("SELECT COUNT(*) as count FROM users").get() as any;
  if (userCount.count === 0) {
    db.prepare("INSERT INTO users (username, password, role, nome_completo) VALUES (?, ?, ?, ?)").run('admin', env.adminDefaultPassword, 'admin', 'Administrador do Posto');
    db.prepare("INSERT INTO users (username, password, role, nome_completo) VALUES (?, ?, ?, ?)").run('enfermeiro', env.enfermeiroDefaultPassword, 'enfermeiro', 'Enfermeiro de Turno');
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

  const insertVaccine = db.prepare(`
    INSERT INTO vacinas (nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const findVaccine = db.prepare("SELECT id FROM vacinas WHERE nome = ?");

  for (const v of initialVaccines) {
    if (!findVaccine.get(v[0])) insertVaccine.run(...v);
  }
};
seedData();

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
  if (data.numero_identificacao) {
    const bi = validateAngolanBI(data.numero_identificacao);
    if (!bi.ok) return bi.error || 'Numero do bilhete incorrecto.';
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

  const authenticate = (req: any, res: any, next: any) => {
    const headerId = req.headers['x-user-id'];
    const userId = Array.isArray(headerId) ? headerId[0] : (headerId || req.body?.userId || req.query?.userId);
    if (!userId) {
      return res.status(401).json({ error: 'Nao autorizado. Inicie sessao novamente.' });
    }
    const user = db.prepare("SELECT id, username, role, nome_completo, email, activated FROM users WHERE id = ?").get(userId) as any;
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

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'Vacina Ja API',
      environment: env.nodeEnv,
      lookupConfigured: Boolean(env.nifLookupUrl),
      timestamp: new Date().toISOString(),
    });
  });

  // Middleware for simple logging
  const logAction = (userId: number, acao: string, entidade?: string, entidadeId?: number | null, detalhes?: string) => {
    try {
      db.prepare("INSERT INTO audit_logs (user_id, acao, entidade, entidade_id, detalhes) VALUES (?, ?, ?, ?, ?)").run(userId, acao, entidade, entidadeId, detalhes);
    } catch (e) {
      console.error("Audit log error:", e);
    }
  };

  // Auth API
  app.post("/api/auth/login", (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Utilizador e palavra-passe sao obrigatorios.' });
    const user = db.prepare("SELECT * FROM users WHERE username = ? AND password = ?").get(username, password) as any;
    if (user) {
      if (!user.activated && user.temporary_password !== password) {
         return res.status(403).json({ error: "Conta não ativada. Use o Primeiro Acesso." });
      }
      logAction(user.id, "LOGIN", "users", user.id);
      const { password: _, temporary_password: __, ...userWithoutPass } = user;
      res.json(userWithoutPass);
    } else {
      res.status(401).json({ error: "Credenciais inválidas" });
    }
  });

  app.post("/api/auth/first-access", (req, res) => {
    const { username, tempPassword, newPassword } = req.body || {};
    if (!username || !tempPassword) return res.status(400).json({ error: 'Utilizador e palavra-passe temporaria sao obrigatorios.' });
    if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'A nova palavra-passe deve ter no minimo 6 caracteres.' });
    const user = db.prepare("SELECT * FROM users WHERE username = ? AND (password = ? OR temporary_password = ?)").get(username, tempPassword, tempPassword) as any;
    
    if (user) {
      db.prepare("UPDATE users SET password = ?, temporary_password = NULL, activated = 1 WHERE id = ?").run(newPassword, user.id);
      logAction(user.id, "FIRST_ACCESS_ACTIVATE", "users", user.id);
      const { password: _, temporary_password: __, ...userWithoutPass } = user;
      res.json({ ...userWithoutPass, activated: 1 });
    } else {
      res.status(401).json({ error: "Credenciais temporárias inválidas" });
    }
  });

  app.post("/api/auth/forgot-password", (req, res) => {
    const { email } = req.body;
    const user = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as any;
    if (user) {
      const newTempPass = Math.random().toString(36).slice(-8);
      db.prepare("UPDATE users SET temporary_password = ? WHERE id = ?").run(newTempPass, user.id);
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

  app.post("/api/auth/register", authenticate, requireAdmin, (req, res) => {
    const { username, password, nome_completo, email } = req.body || {};
    try {
      if (!username || !/^[A-Za-z0-9._-]{3,30}$/.test(String(username).trim())) return res.status(400).json({ error: 'Username invalido (3-30 caracteres: letras, numeros, ponto, hifen ou underscore).' });
      if (!password || String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });

      const info = db.prepare(`
        INSERT INTO users (username, password, role, nome_completo, email, activated)
        VALUES (?, ?, 'enfermeiro', ?, ?, 1)
      `).run(String(username).trim(), password, String(nome_completo).trim(), String(email).trim());
      res.json({ id: info.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: "Utilizador ou email já existe" });
    }
  });

  // Users API
  app.get("/api/users", authenticate, requireAdmin, (req, res) => {
    const users = db.prepare("SELECT id, username, role, nome_completo FROM users ORDER BY nome_completo ASC").all();
    res.json(users);
  });

  app.post("/api/users", authenticate, requireAdmin, (req, res) => {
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
        const info = db.prepare(`
          INSERT INTO users (username, password, role, nome_completo, email, activated, temporary_password)
          VALUES (?, ?, ?, ?, ?, 0, ?)
        `).run(String(username).trim(), password, role, String(nome_completo).trim(), email || null, temporary_password);
        res.json({ id: info.lastInsertRowid });
      } else {
        const info = db.prepare(`
          INSERT INTO users (username, password, role, nome_completo, email)
          VALUES (?, ?, ?, ?, ?)
        `).run(String(username).trim(), password, role, String(nome_completo).trim(), email || null);
        res.json({ id: info.lastInsertRowid });
      }
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe um utilizador com este username.' });
      res.status(400).json({ error: e.message || 'Erro ao criar utilizador.' });
    }
  });

  app.put("/api/users/:id", authenticate, requireAdmin, (req, res) => {
    const { username, password, role, nome_completo, email } = req.body;
    try {
      if (!username || String(username).trim().length < 3) return res.status(400).json({ error: 'Username invalido (minimo 3 caracteres).' });
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      const allowedRoles = ['admin','medico','enfermeiro','laboratorio'];
    if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Perfil invalido.' });
      if (password && String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });

      const existing = db.prepare("SELECT id FROM users WHERE id = ?").get(req.params.id) as any;
      if (!existing) return res.status(404).json({ error: 'Utilizador nao encontrado.' });

      if (password) {
        db.prepare(`
          UPDATE users SET username = ?, password = ?, role = ?, nome_completo = ?, email = ?
          WHERE id = ?
        `).run(String(username).trim(), password, role, String(nome_completo).trim(), email || null, req.params.id);
      } else {
        db.prepare(`
          UPDATE users SET username = ?, role = ?, nome_completo = ?, email = ?
          WHERE id = ?
        `).run(String(username).trim(), role, String(nome_completo).trim(), email || null, req.params.id);
      }
      logAction((req as any).user.id, "UPDATE_USER", "users", Number(req.params.id));
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao atualizar utilizador.' });
    }
  });

  app.delete("/api/users/:id", authenticate, requireAdmin, (req, res) => {
    try {
      const id = Number(req.params.id);
      if (id === (req as any).user.id) return res.status(400).json({ error: 'Nao pode eliminar a sua propria conta.' });
      const target = db.prepare("SELECT id, role FROM users WHERE id = ?").get(id) as any;
      if (!target) return res.status(404).json({ error: 'Utilizador nao encontrado.' });
      if (target.role === 'admin') {
        const admins = db.prepare("SELECT COUNT(*) as c FROM users WHERE role='admin'").get() as any;
        if ((admins?.c || 0) <= 1) return res.status(400).json({ error: 'Nao e possivel eliminar o ultimo administrador.' });
      }
      db.prepare("DELETE FROM users WHERE id = ?").run(id);
      logAction((req as any).user.id, "DELETE_USER", "users", id);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao eliminar utilizador.' });
    }
  });

  app.get("/api/users/profile/:id", authenticate, (req, res) => {
    const user = db.prepare("SELECT id, username, role, nome_completo, email, profile_picture FROM users WHERE id = ?").get(req.params.id);
    if (user) res.json(user);
    else res.status(404).json({ error: "Usuário não encontrado" });
  });

  app.put("/api/users/profile/:id", authenticate, (req, res) => {
    const { nome_completo, email, profile_picture, password } = req.body || {};
    try {
      if (Number(req.params.id) !== Number((req as any).user.id) && (req as any).user.role !== 'admin') {
        return res.status(403).json({ error: 'Nao tem permissao para alterar este perfil.' });
      }
      if (!nome_completo || String(nome_completo).trim().length < 3) return res.status(400).json({ error: 'Nome completo invalido.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Email invalido.' });
      if (password && String(password).length < 6) return res.status(400).json({ error: 'Palavra-passe deve ter no minimo 6 caracteres.' });

      const exists = db.prepare("SELECT id FROM users WHERE id = ?").get(req.params.id) as any;
      if (!exists) return res.status(404).json({ error: "Usuário não encontrado" });

      if (password) {
        db.prepare("UPDATE users SET nome_completo = ?, email = ?, profile_picture = ?, password = ? WHERE id = ?")
          .run(String(nome_completo).trim(), email || null, profile_picture || null, password, req.params.id);
      } else {
        db.prepare("UPDATE users SET nome_completo = ?, email = ?, profile_picture = ? WHERE id = ?")
          .run(String(nome_completo).trim(), email || null, profile_picture || null, req.params.id);
      }
      logAction((req as any).user.id, "UPDATE_PROFILE", "users", Number(req.params.id));
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao atualizar perfil.' });
    }
  });

  // Notifications API
  app.get("/api/notifications/:userId", authenticate, (req, res) => {
    const notifications = db.prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 20").all(req.params.userId);
    res.json(notifications);
  });

  app.put("/api/notifications/read/:id", authenticate, (req, res) => {
    db.prepare("UPDATE notifications SET read = 1 WHERE id = ?").run(req.params.id);
    res.json({ success: true });
  });

  app.delete("/api/notifications/:id", authenticate, (req, res) => {
    db.prepare("DELETE FROM notifications WHERE id = ?").run(req.params.id);
    res.json({ success: true });
  });

  // Appointments (Agendamentos) API
  app.get("/api/agendamentos/today", authenticate, (req, res) => {
    const appointments = db.prepare(`
      SELECT a.*, p.nome as paciente_nome, v.nome as vacina_nome
      FROM agendamentos a
      JOIN pacientes p ON a.paciente_id = p.id
      JOIN vacinas v ON a.vacina_id = v.id
      WHERE a.data_agendada = date('now') AND a.status = 'pendente'
      ORDER BY a.hora_agendada ASC
    `).all();
    res.json(appointments);
  });

  app.post("/api/agendamentos", authenticate, (req, res) => {
    const { paciente_id, vacina_id, data_agendada, hora_agendada } = req.body;
    try {
      const info = db.prepare("INSERT INTO agendamentos (paciente_id, vacina_id, data_agendada, hora_agendada) VALUES (?, ?, ?, ?)")
        .run(paciente_id, vacina_id, data_agendada, hora_agendada);
      res.json({ id: info.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  // Consulta de dados por BI/NIF (preenchimento automatico do cadastro)
  
async function lookupAgtPortal(bi: string) {
  const pageUrl = 'https://portaldocontribuinte.minfin.gov.ao/consultar-nif-do-contribuinte';
  const getRes = await fetch(pageUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' } });
  const html = await getRes.text();
  const viewStateMatch = html.match(/name="javax\.faces\.ViewState"[^>]*value="([^"]+)"/);
  const formActionMatch = html.match(/<form id="j_id_2x"[^>]*action="([^"]*)"/);
  const btnMatch = html.match(/name="(j_id_2x:j_id_[^"]+)"[^>]*class="ui-button/);
  if (!viewStateMatch) return { found: false, manual: true, message: 'N?o foi poss?vel iniciar consulta no portal AGT. Preencha manualmente.' };
  const viewState = viewStateMatch[1];
  const action = formActionMatch ? new URL(formActionMatch[1], pageUrl).toString() : pageUrl;
  const btn = btnMatch ? btnMatch[1] : 'j_id_2x:j_id_34';

  const body = new URLSearchParams();
  body.set('javax.faces.partial.ajax', 'true');
  body.set('javax.faces.source', btn);
  body.set('javax.faces.partial.execute', 'j_id_2x');
  body.set('javax.faces.partial.render', 'showpanelNIF');
  body.set(btn, btn);
  body.set('j_id_2x', 'j_id_2x');
  body.set('j_id_2x:txtNIFNumber', bi);
  body.set('j_id_2x_SUBMIT', '1');
  body.set('javax.faces.ViewState', viewState);

  const postRes = await fetch(action, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Faces-Request': 'partial/ajax',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': 'Mozilla/5.0',
      'Referer': pageUrl,
    },
    body: body.toString(),
  });
  const xml = await postRes.text();
  const updates = Array.from(xml.matchAll(/<update[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/update>/g)).map((m: any) => m[1]).join('\n');
  const text = updates
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+\n/g, '\n').replace(/\n\s+/g, '\n').replace(/[ \t]{2,}/g, ' ')
    .trim();

  if (!text || /n[?a]o\s+foi\s+encontrad|inexistente|inv[?a]lido|nenhum registo/i.test(text)) {
    return { found: false, manual: true, message: 'NIF n?o encontrado no portal AGT. Preencha os dados manualmente.', raw: text.slice(0,500) };
  }
  const pick = (labels: string[]) => {
    for (const label of labels) {
      const m = text.match(new RegExp(label + '\\s*:?\\s*([^\\n]+)', 'i'));
      if (m && m[1]) return m[1].trim();
    }
    return '';
  };
  const nome = pick(['Nome Completo', 'Nome', 'Denomina??o', 'Denominacao', 'Firma', 'Nome/Raz?o Social']);
  const nif = pick(['NIF', 'N?mero de Identifica??o Fiscal', 'Numero de Identificacao Fiscal']) || bi;
  if (!nome) {
    return { found: false, manual: true, message: 'Portal AGT consultado, mas n?o foi poss?vel extrair os dados automaticamente. Preencha manualmente.', raw: text.slice(0,800) };
  }
  return { found: true, source: 'agt_portal', bi, nif, nome_completo: nome, raw_text: text.slice(0,800) };
}

app.get("/api/lookup/bi/:bi", authenticate, async (req, res) => {
  const raw = String(req.params.bi || "").trim().toUpperCase();
  const bi = normalizeBI(raw);
  const biCheck = validateAngolanBI(bi);
  if (!biCheck.ok) {
    return res.status(400).json({ found: false, error: biCheck.error || "n?mero do bilhete incorrecto" });
  }

  const local = db.prepare("SELECT id, bi, nome_completo, data_nascimento, genero, provincia, municipio, telefone FROM pacientes WHERE bi = ?").get(bi) as any;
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

  // Consulta autom?tica pelo portal p?blico AGT (quando ativado)
  if (env.nifLookupProvider === 'agt_portal' || env.nifLookupUrl === 'agt_portal') {
    try {
      const result = await lookupAgtPortal(bi);
      return res.json(result);
    } catch (err: any) {
      return res.json({ found: false, source: 'agt_portal', bi, nif: bi, manual: true, message: 'Falha ao consultar portal AGT. Tente novamente ou preencha manualmente.' });
    }
  }

  if (!env.nifLookupUrl) {
    return res.json({
      found: false,
      source: "none",
      bi,
      nif: bi,
      manual: true,
      message: 'Consulta autom?tica AGT/NIF n?o configurada. Preencha os dados manualmente ou consulte no Portal do Contribuinte: https://portaldocontribuinte.minfin.gov.ao/consultar-nif-do-contribuinte',
    });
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

app.get("/api/pacientes", authenticate, (req, res) => {
    const q = req.query.q as string;
    let patients;
    if (q) {
      patients = db.prepare("SELECT * FROM pacientes WHERE nome LIKE ? OR numero_identificacao LIKE ?").all(`%${q}%`, `%${q}%`);
    } else {
      patients = db.prepare("SELECT * FROM pacientes ORDER BY criado_em DESC LIMIT 50").all();
    }
    res.json(patients);
  });

  app.post("/api/pacientes", authenticate, (req, res) => {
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
      const info = db.prepare(`
        INSERT INTO pacientes (nome, data_nascimento, sexo, gravida, mulher_idade_fertil, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(nome, data_nascimento, sexo, gravidaFinal, mulher_idade_fertil, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao);
      logAction((req as any).user?.id || 1, "CREATE", "pacientes", Number(info.lastInsertRowid), `Cadastrou paciente: ${nome}`);
      res.json({ id: info.lastInsertRowid, success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe um paciente com este numero de identificacao.' });
      res.status(400).json({ error: msg || 'Erro ao cadastrar paciente.' });
    }
  });

  app.put("/api/pacientes/:id", authenticate, (req, res) => {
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
      const existing = db.prepare("SELECT id FROM pacientes WHERE id = ?").get(req.params.id) as any;
      if (!existing) return res.status(404).json({ error: 'Paciente nao encontrado.' });
      db.prepare(`
        UPDATE pacientes SET nome = ?, data_nascimento = ?, sexo = ?, gravida = ?, mulher_idade_fertil = ?, data_parto = ?, localidade = ?, provincia = ?, contacto_responsavel = ?, numero_identificacao = ?
        WHERE id = ?
      `).run(nome, data_nascimento, sexo, gravidaFinal, mulher_idade_fertil, data_parto, localidade, provincia, contacto_responsavel, numero_identificacao, req.params.id);
      logAction((req as any).user?.id || 1, "UPDATE", "pacientes", Number(req.params.id), `Atualizou dados do paciente: ${nome}`);
      res.json({ success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe um paciente com este numero de identificacao.' });
      res.status(400).json({ error: msg || 'Erro ao atualizar paciente.' });
    }
  });

  app.delete("/api/pacientes/:id", authenticate, (req, res) => {
    try {
      db.prepare("DELETE FROM pacientes WHERE id = ?").run(req.params.id);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.get("/api/pacientes/:id", authenticate, (req, res) => {
    const patient = db.prepare("SELECT * FROM pacientes WHERE id = ?").get(req.params.id);
    const history = db.prepare(`
      SELECT a.*, v.nome as vacina_nome, v.grupo_alvo as vacina_grupo,
             v.total_doses_esquema as vacina_total_doses,
             f.lote as lote, u.nome_completo as responsavel_nome
      FROM administracoes a 
      JOIN vacinas v ON a.vacina_id = v.id 
      LEFT JOIN frascos_stock f ON a.frasco_id = f.id
      LEFT JOIN users u ON a.user_id = u.id
      WHERE a.paciente_id = ?
      ORDER BY a.data_administracao DESC, a.id DESC
    `).all(req.params.id);
    res.json({ ...(patient as any || {}), history });
  });

  // Vaccines API
  app.get("/api/vacinas", authenticate, (req, res) => {
    const vaccines = db.prepare("SELECT * FROM vacinas ORDER BY nome ASC").all();
    res.json(vaccines);
  });

  app.post("/api/vacinas", authenticate, requireAdmin, (req, res) => {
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
      const info = db.prepare(`
        INSERT INTO vacinas (nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses);
      res.json({ id: info.lastInsertRowid, success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe uma vacina com este nome.' });
      res.status(400).json({ error: msg || 'Erro ao cadastrar vacina.' });
    }
  });

  app.put("/api/vacinas/:id", authenticate, requireAdmin, (req, res) => {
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
      const exists = db.prepare("SELECT id FROM vacinas WHERE id = ?").get(req.params.id);
      if (!exists) return res.status(404).json({ error: 'Vacina nao encontrada.' });
      db.prepare(`
        UPDATE vacinas SET nome = ?, doses_por_frasco = ?, prazo_uso_horas = ?, grupo_alvo = ?, total_doses_esquema = ?, idade_minima_meses = ?, idade_maxima_meses = ?
        WHERE id = ?
      `).run(nome, doses_por_frasco, prazo_uso_horas, grupo_alvo, total_doses_esquema, idade_minima_meses, idade_maxima_meses, req.params.id);
      res.json({ success: true });
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('UNIQUE')) return res.status(400).json({ error: 'Ja existe uma vacina com este nome.' });
      res.status(400).json({ error: msg || 'Erro ao atualizar vacina.' });
    }
  });

  app.delete("/api/vacinas/:id", authenticate, requireAdmin, (req, res) => {
    try {
      db.prepare("DELETE FROM vacinas WHERE id = ?").run(req.params.id);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.get("/api/stock", authenticate, (req, res) => {
    const stock = db.prepare(`
      SELECT v.nome as vacina_nome, v.id as vacina_id, 
             SUM(CASE WHEN f.estado = 'disponivel' THEN 1 ELSE 0 END) as frascos_disponiveis,
             SUM(CASE WHEN f.estado = 'aberto' THEN 1 ELSE 0 END) as frascos_abertos,
             SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN f.doses_restantes ELSE 0 END) as total_doses,
             MIN(CASE WHEN f.estado = 'disponivel' THEN f.validade ELSE NULL END) as validade_proxima
      FROM vacinas v
      LEFT JOIN frascos_stock f ON v.id = f.vacina_id
      GROUP BY v.id
    `).all();
    res.json(stock);
  });

  app.get("/api/stock/abertos", authenticate, (req, res) => {
    const abertos = db.prepare(`
      SELECT f.*, v.nome as vacina_nome, v.prazo_uso_horas
      FROM frascos_stock f
      JOIN vacinas v ON f.vacina_id = v.id
      WHERE f.estado = 'aberto' AND f.doses_restantes > 0
      ORDER BY f.data_expiracao_uso ASC
    `).all();
    res.json(abertos);
  });

  app.post("/api/stock/entrada", authenticate, (req, res) => {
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

      const vaccine = db.prepare("SELECT id, doses_por_frasco, nome FROM vacinas WHERE id = ?").get(vacina_id) as any;
      if (!vaccine) return res.status(404).json({ error: "Vacina nao encontrada." });
      
      const totalDoses = qty * Number(vaccine.doses_por_frasco || 1);
      const info = db.prepare(`
        INSERT INTO frascos_stock (vacina_id, lote, validade, doses_restantes, quantidade_original, estado)
        VALUES (?, ?, ?, ?, ?, 'disponivel')
      `).run(vacina_id, String(lote).trim(), validade, totalDoses, totalDoses);
      
      logAction((req as any).user?.id || 1, "STOCK_ENTRY", "frascos_stock", Number(info.lastInsertRowid), `Entrada de ${qty} frascos de ${vaccine.nome} (Lote: ${String(lote).trim()})`);
      res.json({ success: true, id: info.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: e.message || 'Erro ao registar entrada de stock.' });
    }
  });

  app.get("/api/stock/history", authenticate, (req, res) => {
    const history = db.prepare(`
      SELECT f.*, v.nome as vacina_nome 
      FROM frascos_stock f 
      JOIN vacinas v ON f.vacina_id = v.id 
      ORDER BY f.data_entrada DESC 
      LIMIT 100
    `).all();
    res.json(history);
  });

  app.delete("/api/stock/:id", authenticate, (req, res) => {
    try {
      db.prepare("DELETE FROM frascos_stock WHERE id = ?").run(req.params.id);
      res.json({ success: true });
    } catch (e: any) {
      res.status(400).json({ error: "Não é possível eliminar um frasco com administrações registadas." });
    }
  });

  app.put("/api/stock/:id", authenticate, (req, res) => {
    try {
      const { lote, validade, doses_restantes, estado } = req.body;
      db.prepare(`
        UPDATE frascos_stock 
        SET lote = ?, validade = ?, doses_restantes = ?, estado = ?
        WHERE id = ?
      `).run(lote, validade, doses_restantes, estado, req.params.id);
      res.json({ success: true });
    } catch (e: any) {
      console.error("Stock Update Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/stock/seed-2026", authenticate, requireAdmin, (req, res) => {
    try {
      const { userId } = req.body;
      const vaccines = db.prepare("SELECT * FROM vacinas").all() as any[];
      const insert = db.prepare(`
        INSERT INTO frascos_stock (vacina_id, lote, validade, doses_restantes, quantidade_original, estado)
        VALUES (?, ?, ?, ?, ?, 'disponivel')
      `);
      // Validade segura: 31 de Dezembro do proximo ano.
      const validade = `${new Date().getFullYear() + 1}-12-31`;

      db.transaction(() => {
        vaccines.forEach(v => {
          // 5 frascos iniciais por vacina
          for (let i = 0; i < 5; i++) {
            insert.run(v.id, `${v.nome.substring(0,3)}-${String(new Date().getFullYear()).slice(-2)}`, validade, v.doses_por_frasco, v.doses_por_frasco);
          }
        });
      })();

      logAction(Number(userId || 1), "STOCK_BATCH_SEED", "vacinas", null, `Carga inicial de stock (5 frascos de cada, validade ${validade})`);
      res.json({ success: true, message: `Stock inicial carregado com sucesso (5 frascos de cada vacina, validade ${validade}).` });
    } catch (e: any) {
      console.error("Stock Batch Seed Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/stock/waste", authenticate, (req, res) => {
    try {
      const { frasco_id, quantidade_perdida, motivo, userId } = req.body;
      
      // 1. Get vial info
      const vial = db.prepare("SELECT * FROM frascos_stock WHERE id = ?").get(frasco_id) as any;
      if (!vial) return res.status(404).json({ error: "Frasco não encontrado" });

      // 2. Insert into desperdicio
      db.prepare(`
        INSERT INTO desperdicio (frasco_id, doses_desperdicadas, motivo)
        VALUES (?, ?, ?)
      `).run(frasco_id, quantidade_perdida, motivo);

      // 3. Update vial
      const newDoses = Math.max(0, vial.doses_restantes - quantidade_perdida);
      db.prepare(`
        UPDATE frascos_stock 
        SET doses_restantes = ?, estado = ? 
        WHERE id = ?
      `).run(newDoses, newDoses === 0 ? 'consumido' : vial.estado, frasco_id);

      logAction(Number(userId || 1), "STOCK_WASTE", "frascos_stock", frasco_id, `Perda de ${quantidade_perdida} doses por ${motivo}`);
      res.json({ success: true });
    } catch (e: any) {
      console.error("Waste Registration Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Administration API
  app.post("/api/administrar", authenticate, (req, res) => {
    const { paciente_id, vacina_id, observacoes } = req.body || {};
    if (!paciente_id || !vacina_id) return res.status(400).json({ error: "Paciente e vacina sao obrigatorios." });

    const patient = db.prepare("SELECT * FROM pacientes WHERE id = ?").get(paciente_id) as any;
    if (!patient) return res.status(404).json({ error: "Paciente nao encontrado." });

    const vaccine = db.prepare("SELECT * FROM vacinas WHERE id = ?").get(vacina_id) as any;
    if (!vaccine) return res.status(404).json({ error: "Vacina nao encontrada." });

    const age = getAgeInfo(patient.data_nascimento);
    const totalMonths = age.totalMonths;
    const years = age.years;
    const dosesTakenRow = db.prepare("SELECT COUNT(*) as count FROM administracoes WHERE paciente_id = ? AND vacina_id = ?").get(paciente_id, vacina_id) as any;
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
    const sameDay = db.prepare("SELECT id FROM administracoes WHERE paciente_id = ? AND vacina_id = ? AND data_administracao = date('now','localtime') LIMIT 1").get(paciente_id, vacina_id) as any;
    if (sameDay) return res.status(400).json({ error: "Esta vacina ja foi registada para este paciente hoje." });

    // Encontrar frasco aberto valido (FIFO) ou disponivel
    let vial = db.prepare(`
      SELECT * FROM frascos_stock 
      WHERE vacina_id = ? AND estado = 'aberto' AND doses_restantes > 0 AND (data_expiracao_uso IS NULL OR datetime(data_expiracao_uso) > datetime('now', 'localtime'))
      ORDER BY datetime(data_abertura) ASC LIMIT 1
    `).get(vacina_id) as any;

    if (!vial) {
      vial = db.prepare(`
        SELECT * FROM frascos_stock 
        WHERE vacina_id = ? AND estado = 'disponivel' AND date(validade) >= date('now', 'localtime') AND doses_restantes > 0
        ORDER BY date(validade) ASC, id ASC LIMIT 1
      `).get(vacina_id) as any;

      if (vial) {
        const prazoHoras = Number(vaccine.prazo_uso_horas || 6);
        db.prepare(`
          UPDATE frascos_stock 
          SET estado = 'aberto', data_abertura = datetime('now', 'localtime'), data_expiracao_uso = datetime('now', 'localtime', '+' || ? || ' hours')
          WHERE id = ?
        `).run(prazoHoras, vial.id);
        vial.estado = 'aberto';
      }
    }

    if (!vial) return res.status(400).json({ error: "Sem stock disponivel/valido para esta vacina." });

    const result = db.transaction(() => {
      const current = db.prepare("SELECT id, doses_restantes, estado FROM frascos_stock WHERE id = ?").get(vial.id) as any;
      if (!current || current.doses_restantes <= 0 || (current.estado !== 'aberto' && current.estado !== 'disponivel')) {
        throw new Error("Frasco invalido para administracao.");
      }
      db.prepare("UPDATE frascos_stock SET doses_restantes = doses_restantes - 1 WHERE id = ?").run(vial.id);
      const updated = db.prepare("SELECT doses_restantes FROM frascos_stock WHERE id = ?").get(vial.id) as any;
      if (updated.doses_restantes === 0) {
        db.prepare("UPDATE frascos_stock SET estado = 'consumido', doses_restantes = 0 WHERE id = ?").run(vial.id);
      } else {
        db.prepare("UPDATE frascos_stock SET estado = 'aberto' WHERE id = ?").run(vial.id);
      }

      const info = db.prepare(`
        INSERT INTO administracoes (paciente_id, vacina_id, frasco_id, user_id, numero_dose, observacoes)
        VALUES (?, ?, ?, ?, ?, ?)
            `).run(paciente_id, vacina_id, vial.id, (req as any).user?.id || null, dosesTakenCount + 1, (observacoes || null) as any);

      const finalVial = db.prepare("SELECT doses_restantes FROM frascos_stock WHERE id = ?").get(vial.id) as any;
      return { adminId: info.lastInsertRowid, remaining: finalVial?.doses_restantes ?? 0 };
    })();

    logAction((req as any).user?.id || 1, "ADMINISTER_VACCINE", "administracoes", Number(result.adminId), `Vacinou paciente ${patient.nome} com ${vaccine.nome}`);
    res.json({ 
      success: true, 
      id: result.adminId, 
      message: "Vacina administrada com sucesso.",
      dosage_info: { remaining: result.remaining }
    });
  });

  app.get("/api/dashboard/recent", authenticate, (req, res) => {
    try {
      const rows = db.prepare(`
        SELECT a.id, a.paciente_id, a.vacina_id, a.numero_dose,
               a.data_administracao, a.hora_administracao,
               p.nome as paciente_nome, v.nome as vacina_nome
        FROM administracoes a
        LEFT JOIN pacientes p ON a.paciente_id = p.id
        LEFT JOIN vacinas v ON a.vacina_id = v.id
        WHERE a.data_administracao = date('now','localtime')
        ORDER BY a.hora_administracao DESC, a.id DESC
        LIMIT 15
      `).all();
      res.json(rows);
    } catch (e: any) {
      res.status(500).json({ error: e.message || 'Erro ao carregar vacinacoes recentes.' });
    }
  });

  // Alertas calculados no servidor (stock baixo, frascos a expirar/abertos expirados)
  app.get("/api/alerts", authenticate, (req, res) => {
    try {
      const alerts: any[] = [];
      const now = new Date().toISOString();

      const stock = db.prepare(`
        SELECT v.id, v.nome,
               COALESCE(SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN f.doses_restantes ELSE 0 END), 0) as doses,
               COALESCE(SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN 1 ELSE 0 END), 0) as frascos
        FROM vacinas v
        LEFT JOIN frascos_stock f ON f.vacina_id = v.id
        GROUP BY v.id
      `).all() as any[];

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

      const expiring = db.prepare(`
        SELECT f.id, f.lote, f.validade, v.nome as vacina_nome
        FROM frascos_stock f
        JOIN vacinas v ON f.vacina_id = v.id
        WHERE f.estado = 'disponivel'
          AND date(f.validade) >= date('now','localtime')
          AND date(f.validade) <= date('now','localtime','+30 day')
        ORDER BY date(f.validade) ASC
        LIMIT 20
      `).all() as any[];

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

      const expiredOpen = db.prepare(`
        SELECT f.id, f.lote, f.data_expiracao_uso, v.nome as vacina_nome
        FROM frascos_stock f
        JOIN vacinas v ON f.vacina_id = v.id
        WHERE f.estado = 'aberto' AND f.doses_restantes > 0
          AND f.data_expiracao_uso IS NOT NULL
          AND datetime(f.data_expiracao_uso) <= datetime('now','localtime')
        LIMIT 20
      `).all() as any[];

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
        dosesHoje: (db.prepare("SELECT COUNT(*) as c FROM administracoes WHERE data_administracao = date('now','localtime')").get() as any)?.c || 0,
        pacientes: (db.prepare("SELECT COUNT(*) as c FROM pacientes").get() as any)?.c || 0,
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

  app.get("/api/dashboard/stats", authenticate, (req, res) => {
    try {
      const dosesHoje = db.prepare("SELECT COUNT(*) as count FROM administracoes WHERE data_administracao = date('now', 'localtime')").get() as any;
      const pacientesHoje = db.prepare("SELECT COUNT(DISTINCT paciente_id) as count FROM administracoes WHERE data_administracao = date('now', 'localtime')").get() as any;
      const frascosAbertos = db.prepare("SELECT COUNT(*) as count FROM frascos_stock WHERE estado = 'aberto' AND doses_restantes > 0").get() as any;
      
      const stockBaixo = db.prepare(`
        SELECT COUNT(*) as count FROM (
          SELECT v.id,
                 COALESCE(SUM(CASE WHEN f.estado IN ('disponivel','aberto') THEN f.doses_restantes ELSE 0 END), 0) as doses
          FROM vacinas v
          LEFT JOIN frascos_stock f ON f.vacina_id = v.id
          GROUP BY v.id
          HAVING doses < 10
        )
      `).get() as any;

      const totalDoses = db.prepare("SELECT SUM(doses_restantes) as count FROM frascos_stock WHERE estado IN ('disponivel', 'aberto')").get() as any;
      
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
  app.get("/api/reports/daily", authenticate, (req, res) => {
    try {
      const today = new Date().toISOString().split('T')[0];
      const vaccinations = db.prepare(`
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
      `).all(today);
      res.json(vaccinations);
    } catch (e: any) {
      console.error("Daily Report Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Monthly vaccinations report
  app.get("/api/reports/monthly", authenticate, (req, res) => {
    try {
      const firstDayOfMonth = new Date();
      firstDayOfMonth.setDate(1);
      const monthStart = firstDayOfMonth.toISOString().split('T')[0];
      
      const vaccinations = db.prepare(`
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
      `).all(monthStart);
      res.json(vaccinations);
    } catch (e: any) {
      console.error("Monthly Report Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Patient history report
  app.get("/api/reports/patient-history/:patientId", authenticate, (req, res) => {
    const history = db.prepare(`
      SELECT a.id, a.paciente_id, a.data_administracao, a.hora_administracao, a.numero_dose, a.observacoes,
             v.nome as vacina_nome, v.grupo_alvo,
             u.nome_completo as enfermeiro_nome
      FROM administracoes a
      LEFT JOIN pacientes p ON a.paciente_id = p.id
      LEFT JOIN vacinas v ON a.vacina_id = v.id
      LEFT JOIN users u ON a.user_id = u.id
      WHERE a.paciente_id = ?
      ORDER BY a.data_administracao DESC, a.hora_administracao DESC
    `).all(req.params.patientId);
    res.json(history);
  });

  // Waste report (expired/damaged vaccines)
  app.get("/api/reports/waste", authenticate, (req, res) => {
    const waste = db.prepare(`
      SELECT d.id, d.doses_desperdicadas, d.motivo, d.data_registo,
             fs.lote, v.nome as vacina_nome
      FROM desperdicio d
      JOIN frascos_stock fs ON d.frasco_id = fs.id
      JOIN vacinas v ON fs.vacina_id = v.id
      ORDER BY d.data_registo DESC
    `).all();
    res.json(waste);
  });

  // Coverage report (vaccinations by target group)
  app.get("/api/reports/coverage", authenticate, (req, res) => {
    try {
      const coverage = db.prepare(`
        SELECT v.grupo_alvo, 
               COUNT(DISTINCT a.paciente_id) as total_vacinados,
               (SELECT COUNT(*) FROM pacientes) as total_pacientes,
               COUNT(*) as total_doses
        FROM administracoes a
        LEFT JOIN vacinas v ON a.vacina_id = v.id
        GROUP BY v.grupo_alvo
      `).all();
      res.json(coverage);
    } catch (e: any) {
      console.error("Coverage Report Error:", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Backup API
  app.get("/api/system/backup", authenticate, requireAdmin, (req, res) => {
    try {
      const backupPath = path.join(os.tmpdir(), `vacina_ja_backup_${Date.now()}.db`);
      db.backup(backupPath)
        .then(() => {
          res.download(backupPath, "vacina_ja_backup.db", (err) => {
            fs.promises.unlink(backupPath).catch(() => {});
            if (err && !res.headersSent) {
              res.status(500).json({ error: "Erro ao enviar backup" });
            }
          });
        })
        .catch((err) => {
          res.status(500).json({ error: "Erro ao gerar backup" });
        });
    } catch (e) {
      res.status(500).json({ error: "Erro no sistema de backup" });
    }
  });

  // API-only server (frontend is deployed separately on Vercel)
  app.get("/", (_req, res) => {
    res.json({ ok: true, service: "Vacina Ja API", health: "/api/health" });
  });

  // 0.0.0.0 e obrigatorio para funcionar em Render/containers.
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Vacina Ja API running on port ${PORT} (${env.nodeEnv})`);
  });
}


startServer();
