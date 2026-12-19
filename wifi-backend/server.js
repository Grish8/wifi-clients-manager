const { google } = require('googleapis');
const path = require('path');

const dns = require('node:dns');
dns.setDefaultResultOrder('ipv4first');

const express = require('express');
require('dotenv').config();

const cors = require('cors');
const { Pool, types } = require('pg');
const bcrypt = require('bcrypt');
const crypto = require('crypto');

types.setTypeParser(1082, value => value);

const app = express();
app.use(cors());
app.use(express.json());
app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
});

// =====================================================
// STARTUP DIAGNOSTICS
// =====================================================
console.log('');
console.log('========================================');
console.log('  WiFi Manager Backend Starting...');
console.log('========================================');

if (!process.env.DATABASE_URL) {
    console.error('❌ FATAL: DATABASE_URL is not set!');
    console.error('   Create a .env file in this folder with:');
    console.error('   DATABASE_URL=postgresql://your-neon-connection-string');
    console.error('');
    process.exit(1);
}

console.log('✅ DATABASE_URL loaded');
console.log('   Host preview:', process.env.DATABASE_URL.split('@')[1]?.split('/')[0] || 'unknown');
console.log('');

// =====================================================
// DATABASE CONNECTION
// =====================================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});

let lastSyncAt = null;

async function setLastSyncNow() {
    lastSyncAt = new Date().toISOString();
    try {
        await pool.query(
            `INSERT INTO app_meta (key, value, updated_at) VALUES ('last_sync_at', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [lastSyncAt]
        );
    } catch (err) {
        console.error('setLastSync:', err.message);
    }
}

// =====================================================
// Has this client already been renewed for this exact date?
// =====================================================
async function alreadyRenewed(account_number, renewalDateYMD) {
    if (!account_number || !renewalDateYMD) return false;
    const r = await pool.query(
        `SELECT 1
           FROM renewal_history
          WHERE account_number = $1
            AND type = 'renewal'
            AND new_end_date = $2
          LIMIT 1`,
        [account_number, renewalDateYMD]
    );
    return r.rows.length > 0;
}

// Test connection + verify tables
(async () => {
    try {
        const r = await pool.query('SELECT NOW() as now, current_database() as db');
        console.log('✅ Connected to Neon PostgreSQL');
        console.log('   Database:', r.rows[0].db);
        console.log('   Server time:', r.rows[0].now);
        console.log('');

        // clients table — end_date is now NULLABLE
        await pool.query(`
            CREATE TABLE IF NOT EXISTS clients (
                id SERIAL PRIMARY KEY,
                account_number VARCHAR(50) UNIQUE NOT NULL,
                name VARCHAR(150) NOT NULL,
                phone VARCHAR(30) NOT NULL,
                email VARCHAR(150),
                address TEXT,
                plan VARCHAR(100) NOT NULL,
                price NUMERIC(10, 2) NOT NULL,
                start_date DATE,
                end_date DATE
            );
        `);

        // Migration: if the table already exists with NOT NULL, drop that constraint
        await pool.query(`ALTER TABLE clients ALTER COLUMN start_date DROP NOT NULL;`);
        await pool.query(`ALTER TABLE clients ALTER COLUMN end_date DROP NOT NULL;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS pending_end_date BOOLEAN DEFAULT FALSE;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS message_sent BOOLEAN DEFAULT FALSE;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS wifi_disabled BOOLEAN DEFAULT FALSE;`);

        // 🆕 SUSPENSION — new columns
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS suspended BOOLEAN DEFAULT FALSE;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS suspension_start_date DATE;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS suspension_end_date DATE;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS suspension_router_disabled BOOLEAN DEFAULT FALSE;`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS pre_suspension_state VARCHAR(20);`);
        await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS remaining_days_at_suspension INTEGER;`);
        await pool.query(`
            UPDATE clients
               SET remaining_days_at_suspension = end_date - suspension_start_date
             WHERE suspended = TRUE
               AND end_date IS NOT NULL
               AND suspension_start_date IS NOT NULL
               AND remaining_days_at_suspension IS NULL;
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS renewal_history (
                id SERIAL PRIMARY KEY,
                account_number VARCHAR(50) NOT NULL,
                client_name VARCHAR(150) NOT NULL,
                plan VARCHAR(100) NOT NULL,
                type VARCHAR(20) NOT NULL,
                previous_end_date DATE,
                new_end_date DATE,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS admin_credentials (
                id SERIAL PRIMARY KEY,
                password_hash VARCHAR(255) NOT NULL,
                updated_at TIMESTAMP DEFAULT NOW()
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS app_meta (
                key TEXT PRIMARY KEY,
                value TEXT,
                updated_at TIMESTAMP DEFAULT NOW()
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS notified_clients (
                account_number VARCHAR(50) PRIMARY KEY,
                expiring_notified_at TIMESTAMP,
                expired_notified_at TIMESTAMP
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS auth_sessions (
                token TEXT PRIMARY KEY,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        const syncMeta = await pool.query(`SELECT value FROM app_meta WHERE key = 'last_sync_at'`);
        if (syncMeta.rows.length) lastSyncAt = syncMeta.rows[0].value;
        console.log('✅ app_meta ready (last sync: ' + (lastSyncAt || 'never') + ')');

        console.log('✅ All tables ready (clients, renewal_history, admin_credentials, app_meta, notified_clients, auth_sessions)');

        const creds = await pool.query('SELECT COUNT(*) as c FROM admin_credentials');
        if (Number(creds.rows[0].c) === 0) {
            const defaultHash = await bcrypt.hash('admin123', 10);
            await pool.query('INSERT INTO admin_credentials (password_hash) VALUES ($1)', [defaultHash]);
            console.log('✅ Default admin password created: admin123');
            console.log('   ⚠️  Change it after first login!');
        } else {
            console.log('✅ Admin credentials already configured');
        }

        const count = await pool.query('SELECT COUNT(*) as c FROM clients');
        console.log(`   Clients in DB: ${count.rows[0].c}`);

        setTimeout(scanExpiryNotifications, 5000);
        setInterval(scanExpiryNotifications, 60 * 60 * 1000);

        if (process.env.GOOGLE_APPLICATION_CREDENTIALS && process.env.GOOGLE_SHEET_ID) {
            syncFromGoogleSheet().catch(err => console.error('Startup sync error:', err));
        }
    } catch (err) {
        console.error('❌ Database startup FAILED');
        console.error('   Error:', err.message);
        console.error('   Code:', err.code);
    }
    console.log('========================================');
    console.log('');
})();

// =====================================================
// ERROR HELPER
// =====================================================
function sendDbError(res, err, context) {
    console.error(`❌ ${context} error:`, err.message);
    if (err.detail) console.error('   Detail:', err.detail);
    if (err.hint) console.error('   Hint:', err.hint);
    res.status(500).json({
        error: err.message,
        detail: err.detail || null,
        hint: err.hint || null,
        code: err.code || null
    });
}

// =====================================================
// SESSION MANAGEMENT
// =====================================================
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

async function createSession() {
    const token = crypto.randomBytes(32).toString('hex');
    await pool.query('INSERT INTO auth_sessions (token) VALUES ($1)', [token]);
    return token;
}

async function isValidSession(token) {
    if (!token) return false;
    const r = await pool.query(
        'SELECT created_at FROM auth_sessions WHERE token = $1',
        [token]
    );
    if (r.rows.length === 0) return false;
    const age = Date.now() - new Date(r.rows[0].created_at).getTime();
    if (age > SESSION_TTL_MS) {
        await pool.query('DELETE FROM auth_sessions WHERE token = $1', [token]);
        return false;
    }
    return true;
}

async function requireAuth(req, res, next) {
    const token = req.headers['x-auth-token'];
    try {
        if (!(await isValidSession(token))) {
            return res.status(401).json({ error: 'Unauthorized. Please log in.' });
        }
        next();
    } catch (err) {
        sendDbError(res, err, 'Authentication');
    }
}

// =====================================================
// AUTH ROUTES
// =====================================================
app.post('/api/auth/login', async (req, res) => {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'Password required' });
    try {
        const result = await pool.query('SELECT password_hash FROM admin_credentials ORDER BY id DESC LIMIT 1');
        if (result.rows.length === 0) {
            return res.status(500).json({ error: 'Admin credentials not configured' });
        }
        const ok = await bcrypt.compare(password, result.rows[0].password_hash);
        if (!ok) return res.status(401).json({ error: 'Incorrect password' });
        const token = await createSession();
        res.json({ success: true, token });
    } catch (err) {
        sendDbError(res, err, 'Login');
    }
});

app.post('/api/auth/logout', async (req, res) => {
    const token = req.headers['x-auth-token'];
    try {
        if (token) await pool.query('DELETE FROM auth_sessions WHERE token = $1', [token]);
        res.json({ success: true });
    } catch (err) {
        sendDbError(res, err, 'Logout');
    }
});

app.get('/api/auth/verify', requireAuth, (req, res) => {
    res.json({ valid: true });
});

app.post('/api/auth/change-password', requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Both passwords required' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
    try {
        const result = await pool.query('SELECT id, password_hash FROM admin_credentials ORDER BY id DESC LIMIT 1');
        const row = result.rows[0];
        if (!row) return res.status(500).json({ error: 'Admin credentials not configured' });
        const ok = await bcrypt.compare(currentPassword, row.password_hash);
        if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });
        const newHash = await bcrypt.hash(newPassword, 10);
        await pool.query('UPDATE admin_credentials SET password_hash = $1, updated_at = NOW() WHERE id = $2', [newHash, row.id]);
        console.log('✅ Admin password changed');
        res.json({ success: true });
    } catch (err) {
        sendDbError(res, err, 'Change password');
    }
});

// =====================================================
// NOTIFICATIONS (in-memory, capped at 100)
// =====================================================
const notifications = [];

function pushNotification(type, payload) {
    notifications.unshift({
        id: crypto.randomUUID(),
        type,
        ...payload,
        at: new Date().toISOString()
    });
    if (notifications.length > 100) notifications.length = 100;
}

// =====================================================
// HOURLY EXPIRY CLASSIFIER → notifications
// =====================================================
async function scanExpiryNotifications() {
    try {
        const r = await pool.query(`
            SELECT c.account_number, c.name, c.end_date,
                   n.expiring_notified_at, n.expired_notified_at
              FROM clients c
              LEFT JOIN notified_clients n USING (account_number)
             WHERE c.end_date IS NOT NULL
               AND c.pending_end_date = FALSE
               AND c.suspended = FALSE          -- 🆕 SUSPENSION: don't notify suspended clients
        `);

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        for (const row of r.rows) {
            const end = new Date(row.end_date + 'T12:00:00Z');
            end.setHours(0, 0, 0, 0);
            const daysLeft = Math.round((end - today) / (1000 * 60 * 60 * 24));

            if (daysLeft < 0 && !row.expired_notified_at) {
                pushNotification('client_expired', {
                    name: row.name,
                    account_number: row.account_number,
                    days_expired: Math.abs(daysLeft)
                });
                await pool.query(`
                    INSERT INTO notified_clients (account_number, expired_notified_at)
                    VALUES ($1, NOW())
                    ON CONFLICT (account_number)
                    DO UPDATE SET expired_notified_at = NOW()
                `, [row.account_number]);
            } else if (daysLeft >= 0 && daysLeft <= 7 && !row.expiring_notified_at) {
                pushNotification('client_expiring', {
                    name: row.name,
                    account_number: row.account_number,
                    days_left: daysLeft
                });
                await pool.query(`
                    INSERT INTO notified_clients (account_number, expiring_notified_at)
                    VALUES ($1, NOW())
                    ON CONFLICT (account_number)
                    DO UPDATE SET expiring_notified_at = NOW()
                `, [row.account_number]);
            }
        }
    } catch (e) {
        console.error('scanExpiryNotifications:', e.message);
    }
}

// =====================================================
// CLASSIFY NEW/EDITED CLIENT → expiring / expired notifications
// =====================================================
function classifyClientNotification(account_number, name, end_date, pending_end_date, suspended) {
    if (pending_end_date === true || suspended === true || !end_date) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const end = new Date(end_date + 'T12:00:00Z');
    end.setHours(0, 0, 0, 0);
    const daysLeft = Math.round((end - today) / (1000 * 60 * 60 * 24));

    if (daysLeft < 0) {
        pushNotification('client_expired', {
            name, account_number, days_expired: Math.abs(daysLeft)
        });
    } else if (daysLeft <= 7) {
        pushNotification('client_expiring', {
            name, account_number, days_left: daysLeft
        });
    }
}

app.get('/api/notifications', (req, res) => {
    res.json({ items: notifications });
});

// =====================================================
// HEALTH
// =====================================================
app.get('/api/health', async (req, res) => {
    try {
        const r = await pool.query('SELECT NOW() as now');
        res.json({ status: 'ok', database: 'connected', time: r.rows[0].now });
    } catch (err) {
        sendDbError(res, err, 'Health check');
    }
});

// =====================================================
// LIGHTWEIGHT KEEP-ALIVE (no DB hit)
// =====================================================
app.get('/api/ping', (req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
});

// =====================================================
// CLIENTS ROUTES
// =====================================================
app.get('/api/clients', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM clients ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        sendDbError(res, err, 'GET');
    }
});

app.get('/api/clients/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT * FROM clients WHERE id = $1', [id]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        res.json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'GET single');
    }
});

app.post('/api/clients', async (req, res) => {
    const { account_number, name, phone, email, address, plan, price, start_date, end_date } = req.body;
    if (!account_number || !name || !phone || !plan || price == null || !start_date || !end_date) {
        return res.status(400).json({ error: 'Missing required fields' });
    }
    try {
        const result = await pool.query(
            `INSERT INTO clients
                (account_number, name, phone, email, address, plan, price, start_date, end_date, pending_end_date)
             VALUES
                ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE)
             RETURNING *`,
            [account_number, name, phone, email || null, address || null, plan, price, start_date || null, end_date || null]
        );
        console.log(`✅ Added client: ${name} (${account_number})`);
        pushNotification('client_added', { name, account_number, plan });
        classifyClientNotification(account_number, name, end_date, false, false);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ error: 'Account number already exists' });
        sendDbError(res, err, 'POST');
    }
});

app.put('/api/clients/:id', async (req, res) => {
    const { id } = req.params;
    const { account_number, name, phone, email, address, plan, price, start_date, end_date } = req.body;
    if (!account_number || !name || !phone || !plan || price == null || !start_date) {
        return res.status(400).json({ error: 'Missing required fields' });
    }
    try {
        const current = await pool.query(
            'SELECT end_date, pending_end_date, suspended FROM clients WHERE id = $1',
            [id]
        );
        if (current.rows.length === 0) return res.status(404).json({ error: 'Client not found' });

        const previousEndDate = current.rows[0].end_date;
        const wasPending = current.rows[0].pending_end_date === true;
        const wasSuspended = current.rows[0].suspended === true;

        const result = await pool.query(
            `UPDATE clients SET
                account_number = $1, name = $2, phone = $3, email = $4, address = $5,
                plan = $6, price = $7, start_date = $8, end_date = $9,
                pending_end_date = FALSE,
                wifi_disabled = FALSE,
                message_sent = FALSE
             WHERE id = $10
             RETURNING *`,
            [account_number, name, phone, email || null, address || null, plan, price, start_date || null, end_date || null, id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Client not found' });

        await pool.query(`
            DELETE FROM notified_clients
             WHERE account_number = $1
               AND $2::date >= CURRENT_DATE
        `, [account_number, end_date]);

        console.log(`✅ Updated client: ${name} (${account_number})`);
        pushNotification('client_updated', { name, account_number, plan });
        classifyClientNotification(account_number, name, end_date, result.rows[0].pending_end_date, wasSuspended);
        res.json({
            ...result.rows[0],
            _previous_end_date: previousEndDate,
            _was_pending: wasPending
        });
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ error: 'Account number already exists' });
        sendDbError(res, err, 'PUT');
    }
});

// =====================================================
// TOGGLE: message_sent (Expiring Soon tab)
// =====================================================
app.post('/api/clients/:id/toggle-message-sent', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { value } = req.body;
    try {
        const result = await pool.query(
            `UPDATE clients SET message_sent = $1 WHERE id = $2 RETURNING *`,
            [!!value, id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        console.log(`✅ message_sent=${!!value} for ${result.rows[0].account_number}`);
        res.json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'Toggle message_sent');
    }
});

// =====================================================
// TOGGLE: wifi_disabled (Expired Users tab)
// =====================================================
app.post('/api/clients/:id/toggle-wifi-disabled', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { value } = req.body;
    try {
        const result = await pool.query(
            `UPDATE clients SET wifi_disabled = $1 WHERE id = $2 RETURNING *`,
            [!!value, id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        console.log(`✅ wifi_disabled=${!!value} for ${result.rows[0].account_number}`);
        res.json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'Toggle wifi_disabled');
    }
});

// =====================================================
// 🆕 SUSPENSION ROUTES
// =====================================================

// ── Suspend a client ──────────────────────────────────
app.post('/api/clients/:id/suspend', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { suspension_start_date, suspension_end_date, suspension_router_disabled } = req.body;

    if (!suspension_start_date) {
        return res.status(400).json({ error: 'suspension_start_date is required' });
    }
    if (suspension_end_date && suspension_end_date < suspension_start_date) {
        return res.status(400).json({ error: 'suspension_end_date cannot be before suspension_start_date' });
    }

    try {
        const current = await pool.query(
            'SELECT account_number, name, suspended, end_date, pending_end_date FROM clients WHERE id = $1',
            [id]
        );
        if (current.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        if (current.rows[0].suspended === true) {
            return res.status(409).json({ error: 'Client is already suspended' });
        }

        const row = current.rows[0];

        // Determine which tab the client is in right now
        let preState = 'active';
        let remainingDays = null;   // 🆕 frozen remaining days
        if (row.pending_end_date === true || !row.end_date) {
            preState = 'pending';
        } else {
            const end = new Date(row.end_date + 'T12:00:00Z');
            const today = new Date(); today.setHours(0,0,0,0);
            remainingDays = Math.round((end - today) / (1000*60*60*24));
            preState = remainingDays < 0 ? 'expired' : 'active';
        }

        const result = await pool.query(
            `UPDATE clients SET
                suspended = TRUE,
                suspension_start_date = $1,
                suspension_end_date = $2,
                suspension_router_disabled = $3,
                pre_suspension_state = $4,
                remaining_days_at_suspension = $5
             WHERE id = $6
             RETURNING *`,
            [
                suspension_start_date,
                suspension_end_date || null,
                !!suspension_router_disabled,
                preState,
                remainingDays,           // 🆕 frozen value (null for pending)
                id
            ]
        );
        console.log(`⏸ Suspended: ${result.rows[0].name} (${result.rows[0].account_number})` +
                    (suspension_end_date ? ` until ${suspension_end_date}` : ' (indefinite)') +
                    ` · pre-state=${preState}` +
                    (remainingDays !== null ? ` · frozen remaining=${remainingDays}d` : ''));
        pushNotification('client_suspended', {
            name: result.rows[0].name,
            account_number: result.rows[0].account_number,
            suspension_end_date: suspension_end_date || null
        });
        res.json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'Suspend');
    }
});

// ── Toggle router-disabled flag while suspended ───────
app.put('/api/clients/:id/suspend', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { suspension_router_disabled } = req.body;
    try {
        const result = await pool.query(
            `UPDATE clients SET suspension_router_disabled = $1
             WHERE id = $2 AND suspended = TRUE
             RETURNING *`,
            [!!suspension_router_disabled, id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Suspended client not found' });
        }
        console.log(`✅ Router-disabled=${!!suspension_router_disabled} for ${result.rows[0].account_number}`);
        res.json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'Suspend router toggle');
    }
});

// ── End suspension: return client to the tab it belonged to ──
app.post('/api/clients/:id/end-suspension', requireAuth, async (req, res) => {
    const { id } = req.params;

    try {
        const current = await pool.query(
            `SELECT account_number, name, plan, suspended, end_date, pending_end_date,
                    pre_suspension_state, remaining_days_at_suspension
               FROM clients WHERE id = $1`,
            [id]
        );
        if (current.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        if (current.rows[0].suspended !== true) {
            return res.status(409).json({ error: 'Client is not currently suspended' });
        }

        const row = current.rows[0];
        const preState = row.pre_suspension_state || 'active';
        const previousEndDate = row.end_date;
        const frozenDays = row.remaining_days_at_suspension;   // 🆕

        let result;
        let returnedTo;
        let newEndDate = null;

        if (preState === 'pending') {
            result = await pool.query(
                `UPDATE clients SET
                    suspended = FALSE,
                    suspension_start_date = NULL,
                    suspension_end_date = NULL,
                    suspension_router_disabled = FALSE,
                    pre_suspension_state = NULL,
                    remaining_days_at_suspension = NULL,
                    end_date = NULL,
                    pending_end_date = TRUE
                 WHERE id = $1
                 RETURNING *`,
                [id]
            );
            returnedTo = 'Pending End Date';

        } else if (preState === 'expired') {
            result = await pool.query(
                `UPDATE clients SET
                    suspended = FALSE,
                    suspension_start_date = NULL,
                    suspension_end_date = NULL,
                    suspension_router_disabled = FALSE,
                    pre_suspension_state = NULL,
                    remaining_days_at_suspension = NULL,
                    pending_end_date = FALSE
                 WHERE id = $1
                 RETURNING *`,
                [id]
            );
            returnedTo = 'Expired Users';

        } else {
            // active/expiring → new end date = today + frozen remaining days
            if (frozenDays === null || frozenDays === undefined) {
                return res.status(400).json({ error: 'remaining_days_at_suspension is missing — cannot resume' });
            }
            const today = new Date(); today.setHours(0,0,0,0);
            const newEnd = new Date(today.getTime() + frozenDays * 24*60*60*1000);
            newEndDate = `${newEnd.getFullYear()}-${String(newEnd.getMonth()+1).padStart(2,'0')}-${String(newEnd.getDate()).padStart(2,'0')}`;

            result = await pool.query(
                `UPDATE clients SET
                    suspended = FALSE,
                    suspension_start_date = NULL,
                    suspension_end_date = NULL,
                    suspension_router_disabled = FALSE,
                    pre_suspension_state = NULL,
                    remaining_days_at_suspension = NULL,
                    pending_end_date = FALSE,
                    end_date = $1
                 WHERE id = $2
                 RETURNING *`,
                [newEndDate, id]
            );
            returnedTo = 'Active Clients';

            try {
                await pool.query(
                    `INSERT INTO renewal_history
                        (account_number, client_name, plan, type, previous_end_date, new_end_date)
                     VALUES ($1, $2, $3, 'renewal', $4, $5)`,
                    [
                        result.rows[0].account_number,
                        result.rows[0].name,
                        result.rows[0].plan,
                        previousEndDate || null,
                        newEndDate
                    ]
                );
            } catch (histErr) {
                console.error('History log failed for end-suspension:', histErr.message);
            }
        }

        console.log(`▶ Suspension ended: ${result.rows[0].name} (${result.rows[0].account_number}) → returned to ${returnedTo}` +
                    (newEndDate ? ` · new end date ${newEndDate} (frozen ${frozenDays}d)` : ''));
        pushNotification('client_unsuspended', {
            name: result.rows[0].name,
            account_number: result.rows[0].account_number,
            returned_to: returnedTo,
            new_end_date: newEndDate
        });
        res.json({ ...result.rows[0], _returned_to: returnedTo, _frozen_days: frozenDays });
    } catch (err) {
        sendDbError(res, err, 'End suspension');
    }
});

// =====================================================
// RESET TO PENDING (renewal date set, no end date)
// =====================================================
app.post('/api/clients/:id/reset-pending', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { start_date } = req.body;
    try {
        const cur = await pool.query(
            'SELECT account_number, end_date, suspended FROM clients WHERE id = $1',
            [id]
        );
        if (cur.rows.length === 0) {
            return res.status(404).json({ error: 'Client not found' });
        }
        if (cur.rows[0].suspended === true) {
            return res.status(409).json({ error: 'Cannot reset a suspended client to pending. End the suspension first.' });
        }
        const { account_number } = cur.rows[0];

        if (cur.rows[0].end_date) {
            const check = await pool.query(
                `SELECT 1
                   FROM renewal_history
                  WHERE account_number = $1
                    AND type = 'renewal'
                    AND new_end_date IS NOT NULL
                    AND created_at > NOW() - INTERVAL '30 days'
                  LIMIT 1`,
                [account_number]
            );
            if (check.rows.length > 0) {
                return res.status(409).json({
                    error: 'This client was renewed in the last 30 days — reset to pending is blocked. Delete the renewal history entry first if you really need to reset.'
                });
            }
        }

        const result = await pool.query(
            `UPDATE clients SET
                start_date = COALESCE($1, start_date),
                end_date = NULL,
                pending_end_date = TRUE
             WHERE id = $2
             RETURNING *`,
            [start_date || null, id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        console.log(`✅ Reset to pending: ${result.rows[0].name} (${result.rows[0].account_number})`);
        res.json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'Reset to pending');
    }
});

app.delete('/api/clients/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM clients WHERE id = $1 RETURNING *', [id]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Client not found' });
        console.log(`✅ Deleted client: ${result.rows[0].name} (${result.rows[0].account_number})`);
        pushNotification('client_deleted', {
            name: result.rows[0].name,
            account_number: result.rows[0].account_number
        });
        res.json({ message: 'Client deleted', client: result.rows[0] });
    } catch (err) {
        sendDbError(res, err, 'DELETE');
    }
});

// =====================================================
// RENEWAL HISTORY ROUTES
// =====================================================
app.get('/api/history', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM renewal_history ORDER BY created_at DESC, id DESC');
        res.json(result.rows);
    } catch (err) {
        sendDbError(res, err, 'GET history');
    }
});

app.post('/api/history', async (req, res) => {
    const { account_number, client_name, plan, type, previous_end_date, new_end_date } = req.body;
    if (!account_number || !client_name || !plan || !type) {
        return res.status(400).json({ error: 'Missing required fields' });
    }
    try {
        const result = await pool.query(
            `INSERT INTO renewal_history
                (account_number, client_name, plan, type, previous_end_date, new_end_date)
             VALUES
                ($1, $2, $3, $4, $5, $6)
             RETURNING *`,
            [account_number, client_name, plan, type, previous_end_date || null, new_end_date || null]
        );
        console.log(`✅ History recorded: ${type} - ${client_name}`);
        if (type === 'renewal') {
            pushNotification('renewal', { name: client_name, account_number, plan });
        }
        res.status(201).json(result.rows[0]);
    } catch (err) {
        sendDbError(res, err, 'POST history');
    }
});

app.delete('/api/history/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM renewal_history WHERE id = $1 RETURNING *', [id]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'History record not found' });
        console.log(`✅ Deleted history record #${id}`);
        res.json({ message: 'History record deleted' });
    } catch (err) {
        sendDbError(res, err, 'DELETE history');
    }
});

app.delete('/api/history', async (req, res) => {
    try {
        const result = await pool.query('DELETE FROM renewal_history');
        console.log(`✅ Cleared all history (${result.rowCount} records)`);
        res.json({ message: 'All history cleared', deleted: result.rowCount });
    } catch (err) {
        sendDbError(res, err, 'DELETE all history');
    }
});

// =====================================================
// GOOGLE SHEETS SYNC
// =====================================================
function normalizeSheetDate(v) {
    if (!v) return null;
    const s = String(v).trim();
    if (!s) return null;

    let year, month, day;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        [year, month, day] = s.split('-').map(Number);
    } else {
        const match = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
        if (match) {
            month = Number(match[1]);
            day = Number(match[2]);
            year = Number(match[3]);
            if (year < 100) year += 2000;
            if (month > 12) [month, day] = [day, month];
        } else {
            const parsed = new Date(s);
            if (Number.isNaN(parsed.getTime())) return null;
            year = parsed.getFullYear();
            month = parsed.getMonth() + 1;
            day = parsed.getDate();
        }
    }

    const normalized = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const parsedDate = new Date(`${normalized}T00:00:00Z`);
    return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === normalized
        ? normalized
        : null;
}

async function syncFromGoogleSheet() {
    console.log('🔄 Starting Google Sheets sync...');
    try {
        const keyPath = path.resolve(__dirname, process.env.GOOGLE_APPLICATION_CREDENTIALS);
        const auth = new google.auth.GoogleAuth({
            keyFile: keyPath,
            scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
        });
        const sheets = google.sheets({ version: 'v4', auth });
        let SOURCES = [];
        try {
            const meta = await sheets.spreadsheets.get({
                spreadsheetId: process.env.GOOGLE_SHEET_ID,
                fields: 'sheets.properties.title',
            });
            const titles = (meta.data.sheets || [])
                .map(s => s.properties && s.properties.title)
                .filter(Boolean);

            SOURCES = titles.map(t => ({ id: process.env.GOOGLE_SHEET_ID, tab: t }));
            console.log(`   📑 Found ${SOURCES.length} tab(s): ${titles.join(', ')}`);
        } catch (e) {
            console.error('   ❌ Could not list tabs:', e.message);
            SOURCES = [
                { id: process.env.GOOGLE_SHEET_ID, tab: 'OCTOBER-CONFG' },
                { id: process.env.GOOGLE_SHEET_ID, tab: 'NOVEMBER-CONFIG' },
            ];
        }

        let inserted = 0, updated = 0, skipped = 0, deleted = 0, skippedAlreadyRenewed = 0, movedToPending = 0;
        const errors = [];

        const sheetAccounts = new Set();
        const accumulated = new Map();
        const renewalAccounts = new Set();

        for (const src of SOURCES) {
            if (!src.id) {
                console.log('   ⏭️  Skipping (no ID)');
                continue;
            }

            console.log(`   Reading tab: ${src.tab}`);
            try {
                const response = await sheets.spreadsheets.values.get({
                    spreadsheetId: src.id,
                    range: `'${src.tab}'!A1:ZZ`,
                });
                const rows = response.data.values || [];
                if (rows.length < 2) {
                    console.log(`   ⏭️  No data rows in ${src.tab}`);
                    continue;
                }

                const headers = rows[0];
                const headerIndex = {};
                headers.forEach((h, i) => {
                    if (h) headerIndex[h.trim().toUpperCase()] = i;
                });

                const REQUIRED_SHEET_HEADERS = [
                    'ACCOUNT', 'FIRST NAME', 'SECOND NAME',
                    'PHONE NO.', 'PACKAGE', 'AMOUNT',
                ];
                const missing = REQUIRED_SHEET_HEADERS.filter(h => headerIndex[h] === undefined);
                if (missing.length > 0) {
                    const msg = `Missing header(s) in "${src.tab}": ${missing.join(', ')}`;
                    console.error(`   ❌ ${msg}`);
                    errors.push(msg);
                    continue;
                }

                const get = (row, sheetHeader) => {
                    const idx = headerIndex[sheetHeader.trim().toUpperCase()];
                    if (idx === undefined) return null;
                    const val = row[idx];
                    return val === undefined ? null : String(val).trim();
                };

                for (let r = 1; r < rows.length; r++) {
                    const row = rows[r];
                    if (!row || row.length === 0 || !get(row, 'ACCOUNT')) {
                        skipped++;
                        continue;
                    }

                    const account_number = get(row, 'ACCOUNT');
                    if (account_number) sheetAccounts.add(String(account_number).toUpperCase());

                    const firstName = get(row, 'FIRST NAME');
                    const secondName = get(row, 'SECOND NAME');
                    const fullName = [firstName, secondName].filter(Boolean).join(' ').trim();

                    const renewalDate = get(row, 'RENEWAL DATE');
                    const sheetStartDate = get(row, 'START DATE');
                    const sheetEndDate = get(row, 'END DATE');

                    const renewalNorm = normalizeSheetDate(renewalDate);
                    const startNorm = normalizeSheetDate(sheetStartDate);
                    const endNorm = normalizeSheetDate(sheetEndDate);

                    let startDate, endDate, pendingEndDate;
                    // A client is ONLY "pending end date" when there is a renewal date
                    // AND no end date at all. If END DATE is present, trust it — the client
                    // is active / expiring / expired, never pending.
                    if (endNorm) {
                        // END DATE present → not pending, regardless of RENEWAL DATE
                        startDate = startNorm || renewalNorm || null;
                        endDate = endNorm;
                        pendingEndDate = false;
                    } else if (renewalNorm) {
                        // RENEWAL DATE present but END DATE blank → pending
                        startDate = renewalNorm;
                        endDate = null;
                        pendingEndDate = true;
                    } else {
                        // Neither → leave as-is (will be skipped upstream if no required fields)
                        startDate = startNorm || null;
                        endDate = endNorm || null;
                        pendingEndDate = false;
                    }

                    const record = {
                        account_number,
                        name: fullName,
                        phone: get(row, 'PHONE NO.'),
                        email: get(row, 'EMAIL'),
                        address: get(row, 'LOCATION') || get(row, 'ADDRESS') || null,
                        plan: get(row, 'PACKAGE'),
                        price: parseFloat(get(row, 'AMOUNT')) || 0,
                        start_date: startDate,
                        end_date: endDate,
                    };

                    if (!record.account_number || !record.name || !record.phone || !record.plan) {
                        console.warn(`   ⚠️  Row ${r + 1}: missing required field(s), skipping`);
                        skipped++;
                        continue;
                    }
                    if (renewalNorm && pendingEndDate) renewalAccounts.add(String(account_number).toUpperCase());

                    const key = String(account_number).toUpperCase();
                    const existing = accumulated.get(key);

                    if (!existing) {
                        accumulated.set(key, {
                            record,
                            pendingEndDate,
                            renewalNorm,
                            startNorm,
                            endNorm,
                        });
                    } else {
                        if (pendingEndDate && !existing.pendingEndDate) {
                            accumulated.set(key, {
                                record,
                                pendingEndDate,
                                renewalNorm,
                                startNorm,
                                endNorm,
                            });
                        } else if (!pendingEndDate && existing.pendingEndDate) {
                            existing.record.phone = record.phone || existing.record.phone;
                            existing.record.email = record.email || existing.record.email;
                            existing.record.address = record.address || existing.record.address;
                            existing.record.plan = record.plan || existing.record.plan;
                            existing.record.price = record.price || existing.record.price;
                        } else {
                            existing.record.phone = record.phone || existing.record.phone;
                            existing.record.email = record.email || existing.record.email;
                            existing.record.address = record.address || existing.record.address;
                            existing.record.plan = record.plan || existing.record.plan;
                            existing.record.price = record.price || existing.record.price;
                        }
                    }
                }
            } catch (tabErr) {
                const msg = `Could not read "${src.tab}": ${tabErr.message}`;
                console.error(`   ❌ ${msg}`);
                errors.push(msg);
            }
        }

        console.log(`   💾 Writing ${accumulated.size} unique client(s) to DB…`);

        for (const item of accumulated.values()) {
            const { record, pendingEndDate, renewalNorm } = item;

            if (pendingEndDate && renewalNorm) {
                if (await alreadyRenewed(record.account_number, renewalNorm)) {
                    console.log(`   ⏭️  Skipping ${record.account_number}: already renewed on ${renewalNorm}`);
                    skippedAlreadyRenewed++;
                    skipped++;
                    continue;
                }
            }

            try {
                const result = await pool.query(
                    `INSERT INTO clients
                        (account_number, name, phone, email, address, plan, price, start_date, end_date, pending_end_date)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                     ON CONFLICT (account_number)
                     DO UPDATE SET
                        name    = EXCLUDED.name,
                        phone   = EXCLUDED.phone,
                        email   = EXCLUDED.email,
                        address = EXCLUDED.address,
                        plan    = EXCLUDED.plan,
                        price   = EXCLUDED.price,

                        start_date = CASE
                            WHEN clients.end_date IS NOT NULL
                                 AND clients.end_date >= CURRENT_DATE
                                 AND EXCLUDED.pending_end_date = TRUE
                                THEN clients.start_date
                            WHEN EXCLUDED.pending_end_date = TRUE
                                THEN EXCLUDED.start_date
                            ELSE clients.start_date
                        END,
                        end_date = CASE
                            WHEN clients.end_date IS NOT NULL
                                 AND clients.end_date >= CURRENT_DATE
                                 AND EXCLUDED.pending_end_date = TRUE
                                THEN clients.end_date
                            WHEN EXCLUDED.pending_end_date = TRUE
                                THEN NULL
                            ELSE clients.end_date
                        END,
                        pending_end_date = CASE
                            WHEN clients.end_date IS NOT NULL
                                 AND clients.end_date >= CURRENT_DATE
                                 AND EXCLUDED.pending_end_date = TRUE
                                THEN FALSE
                            WHEN EXCLUDED.pending_end_date = TRUE
                                THEN TRUE
                            ELSE clients.pending_end_date
                        END
                     RETURNING (xmax = 0) AS inserted, id, pending_end_date`,
                    [
                        record.account_number,
                        record.name,
                        record.phone,
                        record.email || null,
                        record.address,
                        record.plan,
                        record.price,
                        record.start_date,
                        record.end_date,
                        pendingEndDate,
                    ]
                );

                if (result.rows[0].inserted) inserted++;
                else updated++;
                if (pendingEndDate && result.rows[0].pending_end_date === true) movedToPending++;

                if (pendingEndDate && renewalNorm && !result.rows[0].inserted &&
                    result.rows[0].pending_end_date === true) {
                    await pool.query(
                        `INSERT INTO renewal_history
                            (account_number, client_name, plan, type, previous_end_date, new_end_date)
                         VALUES ($1, $2, $3, 'renewal', NULL, $4)`,
                        [record.account_number, record.name, record.plan, renewalNorm]
                    );
                }
            } catch (rowErr) {
                const msg = `(${record.account_number}): ${rowErr.message}`;
                console.error(`   ❌ ${msg}`);
                errors.push(msg);
                skipped++;
            }
        }

        if (sheetAccounts.size > 0) {
            console.log(`   🗑️  Checking for deleted accounts (${sheetAccounts.size} accounts in sheet)...`);

            const dbAccounts = await pool.query('SELECT account_number FROM clients');
            const toDelete = dbAccounts.rows
                .map(r => r.account_number)
                .filter(acc => acc && !sheetAccounts.has(String(acc).toUpperCase()));

            if (toDelete.length > 0) {
                for (const acc of toDelete) {
                    try {
                        const del = await pool.query(
                            'DELETE FROM clients WHERE account_number = $1 RETURNING account_number, name',
                            [acc]
                        );
                        if (del.rows.length > 0) {
                            console.log(`   🗑️  Deleted: ${del.rows[0].name} (${del.rows[0].account_number})`);
                            deleted++;
                            try {
                                await pool.query(
                                    `INSERT INTO renewal_history
                                        (account_number, client_name, plan, type, previous_end_date, new_end_date)
                                     VALUES ($1, $2, $3, 'deleted', NULL, NULL)`,
                                    [del.rows[0].account_number, del.rows[0].name, '—']
                                );
                            } catch (histErr) {
                                console.error(`   ⚠️  Failed to log deletion to history: ${histErr.message}`);
                            }
                        }
                    } catch (delErr) {
                        const msg = `Delete failed for ${acc}: ${delErr.message}`;
                        console.error(`   ❌ ${msg}`);
                        errors.push(msg);
                    }
                }
            } else {
                console.log('   ✓ No deleted accounts to remove.');
            }
        } else {
            console.warn('   ⚠️  Skipping deletion step: no accounts were read from the sheet.');
            console.warn('      (Prevents accidental data wipe when the sheet is unreachable.)');
        }

        let skippedRenewals = 0;
        for (const acc of renewalAccounts) {
            const r = await pool.query(
                'SELECT 1 FROM clients WHERE UPPER(account_number) = $1 AND end_date IS NOT NULL',
                [acc]
            );
            if (r.rows.length) skippedRenewals++;
        }
        console.log(`   ℹ️  ${skippedRenewals} client(s) had an end_date in the app — renewal date from sheet was ignored.`);

        console.log(`✅ Sync complete: ${inserted} inserted, ${updated} updated, ${deleted} deleted, ${skipped} skipped`);
        await setLastSyncNow();
        pushNotification('sync', { inserted, updated, deleted });
        return { success: true, inserted, updated, deleted, skipped, skippedRenewals, skippedAlreadyRenewed, movedToPending, errors };
    } catch (err) {
        console.error('❌ Sync failed:', err.message);
        throw err;
    }
}

app.post('/api/sync-sheets', requireAuth, async (req, res) => {
    try {
        const result = await syncFromGoogleSheet();
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/sync-status', async (req, res) => {
    try {
        const result = await pool.query(`SELECT value, updated_at FROM app_meta WHERE key = 'last_sync_at'`);
        res.json({
            lastSyncAt: result.rows.length ? result.rows[0].value : null,
            serverNow: new Date().toISOString()
        });
    } catch (err) {
        sendDbError(res, err, 'sync-status');
    }
});

if (process.env.GOOGLE_APPLICATION_CREDENTIALS && process.env.GOOGLE_SHEET_ID) {
    setInterval(() => {
        syncFromGoogleSheet().catch(err => console.error('Scheduled sync error:', err));
    }, 60 * 60 * 1000);
}

// =====================================================
// START SERVER
// =====================================================
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
    console.log(`🚀 Backend running on http://localhost:${PORT}`);
    console.log(`   Health check:  http://localhost:${PORT}/api/health`);
    console.log(`   Clients API:   http://localhost:${PORT}/api/clients`);
    console.log(`   History API:   http://localhost:${PORT}/api/history`);
    console.log(`   Auth login:    POST http://localhost:${PORT}/api/auth/login`);
    console.log('');
});

process.on('SIGINT', async () => {
    console.log('\n🛑 Shutting down...');
    await pool.end();
    server.close(() => {
        console.log('✅ Server closed');
        process.exit(0);
    });
});

process.on('SIGTERM', async () => {
    await pool.end();
    server.close(() => process.exit(0));
});