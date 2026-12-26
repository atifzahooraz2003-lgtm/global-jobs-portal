require('dotenv').config();
const mongoose = require('mongoose');
const Job = require('./models/Job');
const User = require('./models/User');

let jobsCache = [];
let mongoConnected = false;

function readJobsFromFile() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return [];
    const raw = fs.readFileSync(JOBS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[Jobs] Error reading jobs.json:', err.message);
    return [];
  }
}

async function connectMongoAndSyncJobs() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn('[MongoDB] MONGODB_URI not set; falling back to jobs.json.');
    jobsCache = readJobsFromFile();
    return;
  }
  try {
    await mongoose.connect(uri);
    mongoConnected = true;
    console.log('[MongoDB] Connected to Atlas successfully.');

    const count = await Job.countDocuments();
    const fileJobs = readJobsFromFile();

    if (count === 0 && fileJobs.length > 0) {
      await Job.bulkWrite(
        fileJobs
          .filter((j) => j && j.id)
          .map((j) => ({
            updateOne: {
              filter: { id: String(j.id) },
              update: { $setOnInsert: { ...j, id: String(j.id) } },
              upsert: true
            }
          }))
      );
      console.log(`[MongoDB] Seeded ${fileJobs.length} existing jobs from jobs.json.`);
    }

    await Job.deleteMany({ source: /^jooble$/i });
    const docs = await Job.find({}).sort({ createdAt: -1 }).lean();
    jobsCache = docs.map(({ _id, ...rest }) => rest);

    if (db) {
      try {
        const sqliteUsers = db.prepare('SELECT * FROM users').all();
        const sqliteSaved = db.prepare('SELECT user_id, job_id FROM saved_jobs').all();
        const savedBySqliteUser = new Map();
        for (const s of sqliteSaved) {
          const list = savedBySqliteUser.get(s.user_id) || [];
          list.push(String(s.job_id));
          savedBySqliteUser.set(s.user_id, list);
        }
        for (const u of sqliteUsers) {
          const exists = await User.findOne({ email: String(u.email || '').toLowerCase() }).lean();
          if (!exists) {
            await User.create({
              name: u.name,
              email: String(u.email || '').toLowerCase(),
              password_hash: u.password_hash,
              target_country: u.target_country || '',
              job_alerts: Number(u.job_alerts ?? 1),
              saved_jobs: [...new Set(savedBySqliteUser.get(u.id) || [])],
              created_at: u.created_at || new Date().toISOString()
            });
          }
        }
      } catch (migErr) {
        console.warn('[MongoDB] SQLite user migration note:', migErr.message);
      }
    }
  } catch (err) {
    mongoConnected = false;
    console.error('[MongoDB] Connection/seed error, using jobs.json fallback:', err.message);
    jobsCache = readJobsFromFile();
  }
}
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const axios = require('axios');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, 'data');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const DB_FILE = path.join(DATA_DIR, 'portal.db');
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(JOBS_FILE)) fs.writeFileSync(JOBS_FILE, '[]', 'utf8');
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });

// Optional SQLite fallback if MongoDB is unavailable
let db = null;
try {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(DB_FILE);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      target_country TEXT DEFAULT '',
      job_alerts INTEGER DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS saved_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      job_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, job_id)
    );
  `);
} catch (_) {
  db = null;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    target_country TEXT DEFAULT '',
    job_alerts INTEGER DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS saved_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    job_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(user_id, job_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(PUBLIC_DIR));

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'globalcareer_dev_secret_key',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    }
  })
);

const COUNTRIES = [
  { code: 'ae', name: 'UAE', subtitle: 'High Salary Jobs', flag: 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â¦ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Âª', img: '/images/uae.jpg' },
  { code: 'ca', name: 'Canada', subtitle: 'Great Career Growth', flag: 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â¨ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â¦', img: '/images/canada.jpg' },
  { code: 'gb', name: 'UK', subtitle: 'Skilled Worker Jobs', flag: 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â¬ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â§', img: '/images/uk.jpg' },
  { code: 'us', name: 'USA', subtitle: 'Best Opportunities', flag: 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚ÂºÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â¸', img: '/images/usa.jpg' },
  { code: 'au', name: 'Australia', subtitle: 'Work & Live Better', flag: 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Â¦ÃƒÂ°Ã…Â¸Ã¢â‚¬Â¡Ã‚Âº', img: '/images/Australia.png' }
];

const SITE_CONTACT = {
  email: process.env.SUPPORT_EMAIL || 'support@globalcareerhub.com',
  whatsapp: String(process.env.SUPPORT_WHATSAPP || '923154510656').replace(/\D/g, '')
};

function readJobs() {
  if (mongoConnected) return jobsCache;
  return readJobsFromFile();
}

function writeJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  jobsCache = list;

  try {
    fs.writeFileSync(JOBS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (_) {}

  if (!mongoConnected) return;

  const ids = list.map((j) => j && j.id).filter(Boolean).map(String);
  const ops = list
    .filter((j) => j && j.id)
    .map((j) => ({
      updateOne: {
        filter: { id: String(j.id) },
        update: { $set: { ...j, id: String(j.id) } },
        upsert: true
      }
    }));

  if (ids.length > 0) {
    ops.push({ deleteMany: { filter: { id: { $nin: ids } } } });
  } else {
    ops.push({ deleteMany: { filter: {} } });
  }

  Job.bulkWrite(ops).catch((err) => {
    console.error('[MongoDB] Error saving jobs:', err.message);
  });
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatMongoUser(doc) {
  if (!doc) return null;
  const idStr = String(doc._id);
  return {
    id: idStr,
    _id: idStr,
    name: doc.name,
    email: doc.email,
    target_country: doc.target_country || '',
    job_alerts: Number(doc.job_alerts ?? 1),
    created_at: doc.created_at || ''
  };
}

async function getSafeUser(userId) {
  if (!userId) return null;
  if (mongoConnected) {
    try {
      const doc = await User.findById(String(userId)).lean();
      return formatMongoUser(doc);
    } catch (_) {
      return null;
    }
  }
  if (!db) return null;
  const user = db
    .prepare('SELECT id, name, email, target_country, job_alerts, created_at FROM users WHERE id = ?')
    .get(userId);
  return user || null;
}

async function getUserSavedJobIds(userId) {
  if (!userId) return [];
  if (mongoConnected) {
    try {
      const doc = await User.findById(String(userId)).select('saved_jobs').lean();
      return Array.isArray(doc?.saved_jobs) ? doc.saved_jobs.map(String) : [];
    } catch (_) {
      return [];
    }
  }
  if (!db) return [];
  const rows = db.prepare('SELECT job_id FROM saved_jobs WHERE user_id = ?').all(userId);
  return rows.map((r) => String(r.job_id));
}

function createMailTransporter() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null;
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

async function sendNewJobAlerts(freshJobs) {
  if (!freshJobs || freshJobs.length === 0) return;

  const subscribers = mongoConnected
    ? await User.find({ job_alerts: 1 }).select('name email target_country').lean()
    : (db ? db.prepare('SELECT id, name, email, target_country FROM users WHERE job_alerts = 1').all() : []);

  if (subscribers.length === 0) return;

  const transporter = createMailTransporter();

  for (const sub of subscribers) {
    const pref = (sub.target_country || '').trim().toLowerCase();
    const matched = pref
      ? freshJobs.filter(
          (j) =>
            (j.countryName || '').toLowerCase().includes(pref) ||
            (j.countryCode || '').toLowerCase() === pref
        )
      : freshJobs.slice(0, 5);

    if (matched.length === 0) continue;

    const jobLines = matched
      .slice(0, 8)
      .map((j) => `- ${j.title} (${j.company}, ${j.location})`)
      .join('\n');

    if (!transporter) {
      console.log(`[Job Alert Preview] To: ${sub.email} | Matched: ${matched.length}\n${jobLines}`);
      continue;
    }

    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || `"GlobalCareer Hub" <${SITE_CONTACT.email}>`,
        to: sub.email,
        subject: `${matched.length} New Overseas Job(s) Matching Your Alert`,
        text: `Hi ${sub.name},\n\nNew overseas jobs matching your preferences have been posted:\n\n${jobLines}\n\nVisit GlobalCareer Hub to view details and apply.`
      });
    } catch (err) {
      console.log(`[Alert Mail Error] ${sub.email}: ${err.message}`);
    }
  }
}

async function fetchRemotiveJobsForPortal(seenIds) {
  const response = await axios.get('https://remotive.com/api/remote-jobs', {
    timeout: 15000
  });

  const items = (response.data && Array.isArray(response.data.jobs))
    ? response.data.jobs.slice(0, 40)
    : [];

  const pulled = [];

  for (const item of items) {
    const id = `remotive_${item.id}`;
    if (!item.id || seenIds.has(id)) continue;
    seenIds.add(id);

    const loc = String(item.candidate_required_location || 'Remote / Global').trim();
    const isWorldwide = loc.toLowerCase().includes('worldwide') || loc.toLowerCase().includes('remote');

    const salaryText = String(item.salary || '');
    const nums = salaryText.match(/\d[\d,]*\.?\d*\s*k?/gi) || [];
    const parseNum = (s) => {
      if (!s) return 0;
      const clean = s.toLowerCase().replace(/,/g, '').trim();
      const val = parseFloat(clean);
      if (!Number.isFinite(val)) return 0;
      return clean.endsWith('k') ? Math.round(val * 1000) : Math.round(val);
    };

    const sMin = nums[0] ? parseNum(nums[0]) : 0;
    const sMax = nums[1] ? parseNum(nums[1]) : (sMin > 0 ? sMin : '');

    pulled.push({
      id,
      title: item.title || 'Remote Overseas Role',
      company: item.company_name || 'Remotive Partner',
      location: loc,
      countryCode: isWorldwide ? 'REMOTE' : 'GLOBAL',
      countryName: isWorldwide ? 'Remote / Global' : loc,
      category: item.category || 'Remote',
      salaryMin: sMin,
      salaryMax: sMax,
      currency: salaryText.includes('Ã‚£') ? 'GBP' : salaryText.includes('Ã¢â€šÂ¬') ? 'EUR' : 'USD',
      description: item.description || 'Remote international job opportunity via Remotive.',
      url: item.url || '#',
      redirectUrl: item.url || '#',
      source: 'Remotive',
      createdAt: item.publication_date || new Date().toISOString()
    });
  }

  return pulled;
}

async function fetchAdzunaJobsForPortal(seenIds) {
  const appId = process.env.ADZUNA_APP_ID;
  const appKey = process.env.ADZUNA_APP_KEY;

  if (!appId || !appKey || appId.includes('yahan_apni')) {
    console.log('[Info] Adzuna keys set nahi hain; Remotive feed use ho raha hai.');
    return [];
  }

  const pulled = [];

  for (const country of COUNTRIES) {
    try {
      const url = `https://api.adzuna.com/v1/api/jobs/${country.code}/search/1`;
      const response = await axios.get(url, {
        params: {
          app_id: appId,
          app_key: appKey,
          results_per_page: 12,
          sort_by: 'date'
        },
        timeout: 15000
      });

      const items = (response.data && response.data.results) || [];
      for (const item of items) {
        const id = `${country.code}_${item.id}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        pulled.push({
          id,
          title: item.title || 'Overseas Role',
          company: (item.company && item.company.display_name) || 'Global Employer',
          location: (item.location && item.location.display_name) || country.name,
          countryCode: country.code.toUpperCase(),
          countryName: country.name,
          category: (item.category && item.category.label) || 'General',
          salaryMin: item.salary_min || 0,
          salaryMax: item.salary_max || '',
          description: item.description || 'International job opportunity with verified employer details.',
          url: item.redirect_url || '#',
          redirectUrl: item.redirect_url || '#',
          source: 'Adzuna',
          createdAt: item.created || new Date().toISOString()
        });
      }
    } catch (err) {
      console.log(`[Sync Warning] Adzuna ${country.name} (${country.code}): ${err.message}`);
    }
  }

  return pulled;
}

async function fetchJoobleJobsForPortal(seenIds) {
  const apiKey = process.env.JOOBLE_API_KEY;
  if (!apiKey) {
    console.log('[Info] JOOBLE_API_KEY set nahi hai; Jooble skip ho raha hai.');
    return [];
  }

  const queries = [
    { keywords: 'software developer', location: 'United States', countryCode: 'US', countryName: 'USA' },
    { keywords: 'remote', location: 'United Kingdom', countryCode: 'GB', countryName: 'UK' },
    { keywords: 'engineer', location: 'Canada', countryCode: 'CA', countryName: 'Canada' }
  ];

  const pulled = [];

  for (const q of queries) {
    try {
      const url = `https://jooble.org/api/${apiKey}`;
      const response = await axios.post(url, {
        keywords: q.keywords,
        location: q.location,
        page: 1
      }, { timeout: 15000 });

      const items = (response.data && Array.isArray(response.data.jobs))
        ? response.data.jobs.slice(0, 15)
        : [];

      for (const item of items) {
        const rawId = item.id || `${item.title}_${item.company}`;
        const id = `jooble_${String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)}`;
        if (!item.title || seenIds.has(id)) continue;
        seenIds.add(id);

        pulled.push({
          id,
          title: item.title,
          company: item.company || 'Jooble Partner',
          location: item.location || q.location,
          countryCode: q.countryCode,
          countryName: q.countryName,
          category: q.keywords,
          salaryMin: null,
          salaryMax: null,
          currency: 'USD',
          description: item.snippet || 'International job opportunity via Jooble.',
          url: item.link || '#',
          redirectUrl: item.link || '#',
          source: 'Jooble',
          createdAt: item.updated || new Date().toISOString()
        });
      }
    } catch (err) {
      console.log(`[Sync Warning] Jooble (${q.location}): ${err.message}`);
    }
  }

  return pulled;
}

async function fetchArbeitnowJobsForPortal(seenIds) {
  const response = await axios.get('https://www.arbeitnow.com/api/job-board-api', {
    timeout: 15000,
    headers: { 'User-Agent': 'GlobalCareerHub/1.0' }
  });

  const items = (response.data && Array.isArray(response.data.data))
    ? response.data.data.slice(0, 80)
    : [];

  const pulled = [];

  for (const item of items) {
    const slug = item.slug || `${item.title}_${item.company_name}`;
    const id = `arbeitnow_${String(slug).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)}`;
    if (!item.title || seenIds.has(id)) continue;
    seenIds.add(id);

    const isRemote = Boolean(item.remote);
    const loc = String(item.location || (isRemote ? 'Remote / Europe' : 'Europe')).trim();

    pulled.push({
      id,
      title: item.title,
      company: item.company_name || 'Arbeitnow Partner',
      location: loc,
      countryCode: isRemote ? 'REMOTE' : 'EU',
      countryName: isRemote ? 'Remote / Global' : loc,
      category: Array.isArray(item.tags) && item.tags[0] ? item.tags[0] : 'Remote',
      salaryMin: null,
      salaryMax: null,
      currency: 'EUR',
      description: item.description || 'International job opportunity via Arbeitnow.',
      url: item.url || '#',
      redirectUrl: item.url || '#',
      source: 'Arbeitnow',
      createdAt: item.created_at ? new Date(item.created_at * 1000).toISOString() : new Date().toISOString()
    });
  }

  return pulled;
}


async function fetchAndUpdateJobs() {
  const existing = readJobs();
  const seenIds = new Set(existing.map((j) => String(j.id)));
  const freshJobs = [];

  try {
    const remotiveJobs = await fetchRemotiveJobsForPortal(seenIds);
    freshJobs.push(...remotiveJobs);
  } catch (err) {
    console.log(`[Sync Warning] Remotive: ${err.message}`);
  }

  const adzunaJobs = await fetchAdzunaJobsForPortal(seenIds);
  freshJobs.push(...adzunaJobs);
  const joobleJobs = []; // Jooble disabled due to Cloudflare blocks
  freshJobs.push(...joobleJobs);

  if (freshJobs.length > 0) {
    const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - MAX_AGE_MS;
    const mergedMap = new Map();
    for (const job of [...freshJobs, ...existing]) {
      if (!job || !job.id) continue;
      const key = String(job.id);
      if (!mergedMap.has(key)) mergedMap.set(key, job);
    }
    const sortedAll = [...mergedMap.values()].sort(
      (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
    );
    const activeJobs = sortedAll.filter(
      (j) => new Date(j.createdAt || 0).getTime() >= cutoff
    );
    const updated = (activeJobs.length >= 20 ? activeJobs : sortedAll).slice(0, 500);
    writeJobs(updated);
    console.log(`[Auto-Sync] Added ${freshJobs.length} new jobs. Total: ${updated.length}`);
    await sendNewJobAlerts(freshJobs);
    return { added: freshJobs.length, total: updated.length };
  }

  console.log(`[Auto-Sync] No new jobs added. Total: ${existing.length}`);
  return { added: 0, total: existing.length };
}
// Auth Routes
app.post('/api/auth/register', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const targetCountry = String(req.body.targetCountry || '').trim();
    const jobAlerts = req.body.jobAlerts === false || req.body.jobAlerts === '0' ? 0 : 1;

    if (!name || !email || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Name, valid email, and password (min 6 characters) are required.'
      });
    }

    let newUserId;
    if (mongoConnected) {
      const existing = await User.findOne({ email }).select('_id').lean();
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'An account with this email already exists. Please login.'
        });
      }
      const passwordHash = await bcrypt.hash(password, 10);
      const createdAt = new Date().toISOString();
      const created = await User.create({
        name,
        email,
        password_hash: passwordHash,
        target_country: targetCountry,
        job_alerts: jobAlerts,
        saved_jobs: [],
        created_at: createdAt
      });
      newUserId = String(created._id);
    } else {
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'An account with this email already exists. Please login.'
        });
      }
      const result = db
        .prepare(
          `INSERT INTO users (name, email, password_hash, target_country, job_alerts, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(name, email, passwordHash, targetCountry, jobAlerts, createdAt);
      newUserId = Number(result.lastInsertRowid);
    }

    req.session.userId = newUserId;
    const user = await getSafeUser(req.session.userId);

    return res.status(201).json({
      success: true,
      message: 'Account created successfully! Job alerts are active.',
      user,
      savedJobIds: []
    });
  } catch (err) {
    console.error('[Register Error]:', err);
    return res.status(500).json({ success: false, message: err.message || 'Registration failed.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' });
    }

    let record;
    let recordId;
    if (mongoConnected) {
      record = await User.findOne({ email }).lean();
      recordId = record ? String(record._id) : null;
    } else {
      record = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      recordId = record ? record.id : null;
    }

    if (!record) {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }

    const valid = await bcrypt.compare(password, record.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }

    req.session.userId = recordId;
    const user = await getSafeUser(recordId);
    const savedJobIds = await getUserSavedJobIds(recordId);

    return res.json({
      success: true,
      message: `Welcome back, ${user.name}!`,
      user,
      savedJobIds
    });
  } catch (err) {
    console.error('[Login Error]:', err);
    return res.status(500).json({ success: false, message: 'Login failed.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.json({ success: true, message: 'Logged out.' });
  });
});

app.get('/api/me', async (req, res) => {
  const user = await getSafeUser(req.session.userId);
  if (!user) {
    return res.json({ authenticated: false, user: null, savedJobIds: [] });
  }
  return res.json({
    authenticated: true,
    user,
    savedJobIds: await getUserSavedJobIds(user.id)
  });
});

// Toggle Saved Job (Bookmark)
app.post('/api/saved-jobs/toggle', async (req, res) => {
  const user = await getSafeUser(req.session.userId);
  if (!user) {
    return res.status(401).json({ success: false, message: 'Please login first to save jobs.' });
  }

  const jobId = String(req.body.jobId || '').trim();
  if (!jobId) {
    return res.status(400).json({ success: false, message: 'Job ID is required.' });
  }

  let saved = false;
  if (mongoConnected) {
    const doc = await User.findById(user.id).select('saved_jobs');
    if (!doc) {
      return res.status(401).json({ success: false, message: 'Please login first to save jobs.' });
    }
    const list = Array.isArray(doc.saved_jobs) ? doc.saved_jobs.map(String) : [];
    const idx = list.indexOf(jobId);
    if (idx >= 0) {
      list.splice(idx, 1);
      saved = false;
    } else {
      list.push(jobId);
      saved = true;
    }
    doc.saved_jobs = list;
    await doc.save();
  } else {
    const existing = db
      .prepare('SELECT id FROM saved_jobs WHERE user_id = ? AND job_id = ?')
      .get(user.id, jobId);
    if (existing) {
      db.prepare('DELETE FROM saved_jobs WHERE id = ?').run(existing.id);
      saved = false;
    } else {
      db.prepare('INSERT INTO saved_jobs (user_id, job_id, created_at) VALUES (?, ?, ?)').run(
        user.id,
        jobId,
        new Date().toISOString()
      );
      saved = true;
    }
  }

  return res.json({
    success: true,
    saved,
    savedJobIds: await getUserSavedJobIds(user.id)
  });
});

// Main Landing + Jobs Listing Page (with Filters, Sort & Pagination)
function getSourcePriority(job) {
  const src = String((job && job.source) || '').toLowerCase();
  if (src === 'remotive') return 0;
  if (src === 'arbeitnow') return 1;
  if (src === 'jooble') return 2;
  return 3;
}

app.get('/', async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  const country = (req.query.country || '').trim().toUpperCase();
  const category = (req.query.category || '').trim();
  const minSalaryRaw = Number(req.query.minSalary || 0);
  const minSalary = Number.isFinite(minSalaryRaw) && minSalaryRaw > 0 ? minSalaryRaw : 0;
  const sort = (req.query.sort || 'newest').trim();
  const savedOnly = req.query.saved === '1';

  const currentUser = await getSafeUser(req.session.userId);
  const savedJobIds = currentUser ? await getUserSavedJobIds(currentUser.id) : [];

  const allJobs = readJobs();
  const categories = [...new Set(
    allJobs.map((j) => (j.category || '').trim()).filter(Boolean)
  )].sort((a, b) => a.localeCompare(b));

  let jobs = [...allJobs];

  if (country) {
    jobs = jobs.filter((j) => (j.countryCode || '').toUpperCase() === country);
  }
  if (category) {
    jobs = jobs.filter(
      (j) => (j.category || '').toLowerCase() === category.toLowerCase()
    );
  }
  if (minSalary > 0) {
    jobs = jobs.filter((j) => {
      const sMax = Number(j.salaryMax || 0);
      const sMin = Number(j.salaryMin || 0);
      const refSalary = sMax > 0 ? sMax : sMin;
      return refSalary >= minSalary;
    });
  }
  if (q) {
    jobs = jobs.filter(
      (j) =>
        (j.title || '').toLowerCase().includes(q) ||
        (j.company || '').toLowerCase().includes(q) ||
        (j.location || '').toLowerCase().includes(q) ||
        (j.countryName || '').toLowerCase().includes(q) ||
        (j.category || '').toLowerCase().includes(q)
    );
  }
  if (savedOnly) {
    const savedSet = new Set(savedJobIds);
    jobs = jobs.filter((j) => savedSet.has(String(j.id)));
  }

  if (sort === 'salary_high') {
    jobs.sort((a, b) => Number(b.salaryMax || b.salaryMin || 0) - Number(a.salaryMax || a.salaryMin || 0));
  } else if (sort === 'title_asc') {
    jobs.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
  } else {
    jobs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  }

  const perPage = 10;
  jobs = jobs.filter(j => String((j && j.source) || '').toLowerCase() !== 'jooble');



  const totalJobs = jobs.length;
  const totalPages = Math.max(1, Math.ceil(totalJobs / perPage));
  const rawPage = parseInt(req.query.page, 10);
  const currentPage = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, totalPages) : 1;

  const startIndex = (currentPage - 1) * perPage;
  const paginatedJobs = jobs.slice(startIndex, startIndex + perPage);

  res.render('index', {
    jobs: paginatedJobs,
    totalJobs,
    currentPage,
    totalPages,
    categories,
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser,
    savedJobIds,
    filters: {
      q: req.query.q || '',
      country: req.query.country || '',
      category: req.query.category || '',
      minSalary: minSalary > 0 ? String(minSalary) : '',
      sort,
      saved: savedOnly ? '1' : ''
    },
    synced: req.query.synced === '1',
    hasActiveFilter: Boolean(q || country || category || minSalary > 0 || savedOnly || sort !== 'newest')
  });
});

// Single Job Detail Page (with Google for Jobs JSON-LD)
app.get('/job/:id', async (req, res) => {
  const job = readJobs().find((j) => String(j.id) === String(req.params.id));
  if (!job) {
    return res.status(404).send('Job not found');
  }
  const currentUser = await getSafeUser(req.session.userId);
  const savedJobIds = currentUser ? await getUserSavedJobIds(currentUser.id) : [];
  res.render('job-detail', {
    job,
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser,
    savedJobIds
  });
});
app.get('/about', (req, res) => {
  res.render('about', {
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser: getSafeUser(req.session.userId)
  });
});

app.get('/contact', (req, res) => {
  res.render('contact', {
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser: getSafeUser(req.session.userId),
    successMessage: null,
    errorMessage: null
  });
});

app.post('/contact', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim();
  const message = String(req.body.message || '').trim();

  if (!name || !email || !message) {
    return res.status(400).render('contact', {
      countries: COUNTRIES,
      contact: SITE_CONTACT,
      currentUser: getSafeUser(req.session.userId),
      successMessage: null,
      errorMessage: 'Please fill out your name, email, and message.'
    });
  }

  const transporter = createMailTransporter();
  if (transporter) {
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || `"GlobalCareer Hub" <${SITE_CONTACT.email}>`,
        to: SITE_CONTACT.email,
        replyTo: email,
        subject: `Contact Form Message from ${name}`,
        text: `Name: ${name}\nEmail: ${email}\n\nMessage:\n${message}`
      });
    } catch (err) {
      console.log('[Contact Mail Error]:', err.message);
    }
  } else {
    console.log(`[Contact Message] From: ${name} <${email}> | ${message}`);
  }

  return res.render('contact', {
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser: getSafeUser(req.session.userId),
    successMessage: 'Thank you! Your message has been received.',
    errorMessage: null
  });
});

app.get('/privacy-policy', (req, res) => {
  res.render('privacy-policy', {
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser: getSafeUser(req.session.userId)
  });
});

app.get('/terms', (req, res) => {
  res.render('terms', {
    countries: COUNTRIES,
    contact: SITE_CONTACT,
    currentUser: getSafeUser(req.session.userId)
  });
});
// Dynamic Sitemap for Google Search Console & SEO
// Step 4: Prevent thin search/filter/pagination URLs from diluting crawl/index quality
app.use((req, res, next) => {
  if (req.path === '/' && (req.query.q || req.query.country || req.query.category || req.query.page)) {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  }
  next();
});

app.get('/sitemap.xml', (req, res) => {
  try {
   const forwardedProto = req.headers['x-forwarded-proto'];
const protocol = forwardedProto
  ? forwardedProto.split(',')[0].trim()
  : req.protocol || 'https';
const host = req.get('host') || 'globalcareerhubjobs.com';
const baseUrl = `${protocol}://${host}`;
    const currentJobs = readJobs();

    const staticUrls = [
      `${baseUrl}/`,
      ...COUNTRIES.map((c) => `${baseUrl}/?country=${c.code.toUpperCase()}`)
    ];

    const staticXml = staticUrls
      .map(
        (url) => `  <url>
    <loc>${escapeXml(url)}</loc>
    <changefreq>hourly</changefreq>
    <priority>1.0</priority>
  </url>`
      )
      .join('\n');

    const jobUrls = currentJobs
      .filter((job) => job && job.id)
      .map((job) => {
        const parsedDate = job.createdAt ? new Date(job.createdAt) : new Date();
        const lastMod = !isNaN(parsedDate)
          ? parsedDate.toISOString().split('T')[0]
          : new Date().toISOString().split('T')[0];

        return `  <url>
    <loc>${escapeXml(`${baseUrl}/job/${encodeURIComponent(job.id)}`)}</loc>
    <lastmod>${lastMod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>`;
      })
      .join('\n');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${staticXml}
${jobUrls}
</urlset>`;

    res.header('Content-Type', 'application/xml');
    res.send(xml);
  } catch (err) {
    console.error('[Sitemap Error]:', err);
    res.status(500).send('Error generating sitemap');
  }
});

// Robots.txt for Search Engine Crawlers
app.get('/robots.txt', (req, res) => {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.type('text/plain');
  res.send(`User-agent: *
Allow: /
Sitemap: ${baseUrl}/sitemap.xml
`);
});

// Protected Manual Sync Button Endpoint
app.post('/sync', async (req, res) => {
  const configuredKey = process.env.ADMIN_SYNC_KEY;
  const providedKey =
    req.headers['x-admin-key'] || req.query.key || (req.body && req.body.adminKey);

  if (!configuredKey || providedKey !== configuredKey) {
    return res.status(401).send('Unauthorized: Valid Admin Sync Key is required.');
  }

  await fetchAndUpdateJobs();
  res.redirect('/?synced=1#jobs-section');
});

// JSON API endpoint for live checks
app.get('/api/jobs', (req, res) => {
  const clean = readJobs().filter(j => String((j && j.source) || "").toLowerCase() !== "jooble");
  res.json({ total: clean.length, jobs: clean });
});

// Auto-update every 6 hours
cron.schedule('0 */6 * * *', async () => {
  console.log('[Cron] Running scheduled 6-hour job sync...');
  await fetchAndUpdateJobs();
});


const CAREER_GUIDES = {
  'remote-resume-checklist': {
    title: 'Remote Resume Checklist for International Roles',
    summary: 'How to structure experience, ATS keywords, and proof of work for global remote applications.',
    points: [
      'Lead with measurable impact (revenue, latency, SLA, or ticket volume) instead of duty lists.',
      'Include timezone overlap windows and async communication tools (Slack, Notion, Jira).',
      'Keep links to live portfolios, GitHub repos, or case studies verifiable.'
    ]
  },
  'fintech-operations-interview': {
    title: 'Preparing for Fintech & Payments Operations Interviews',
    summary: 'Core concepts, reconciliation habits, and risk awareness interviewers look for.',
    points: [
      'Understand chargebacks, settlement cycles, idempotency, and audit trails.',
      'Prepare concrete examples of catching edge-case discrepancies calmly.',
      'Know basic compliance concepts (KYC, AML, PCI scope) at a practical level.'
    ]
  },
  'avoid-job-scams': {
    title: 'How to Spot and Avoid Remote Job Scams',
    summary: 'Practical verification steps before sharing personal documents or accepting offers.',
    points: [
      'Never pay for training, equipment kits, visa processing, or onboarding fees.',
      'Verify recruiter domains against the official company website.',
      'Confirm interview channels and offer letters through official company contacts.'
    ]
  }
};

app.get('/guides', (req, res) => {
  const guidesList = Object.entries(CAREER_GUIDES).map(([slug, g]) => ({ slug, ...g }));
  res.render('guide', {
    pageTitle: 'Career Guides',
    heading: 'Career Guides & Remote Prep',
    lead: 'Original checklists and practical advice to help candidates prepare for international roles.',
    items: [],
    guidesList
  });
});

app.get('/guides/:slug', (req, res) => {
  const g = CAREER_GUIDES[req.params.slug];
  if (!g) return res.status(404).redirect('/guides');
  res.render('guide', {
    pageTitle: g.title,
    heading: g.title,
    lead: g.summary,
    items: g.points,
    guidesList: []
  });
});

app.listen(PORT, async () => {
  await connectMongoAndSyncJobs();
  console.log(`GlobalCareer Hub running at http://localhost:${PORT}`);
  await fetchAndUpdateJobs();
});
