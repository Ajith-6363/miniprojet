/**
 * Blood Bank Management - Backend Server
 * Express.js + MySQL
 * Endpoints for donors, receivers, auth, inventory
 */

const express = require('express');
const mysql = require('mysql2/promise');
const bodyParser = require('body-parser');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const app = express();

// Middleware
app.use(cors());
app.use(bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ limit: '10mb', extended: true }));

// MySQL Connection Pool
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'blood_bank',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelayMs: 0,
});

const JWT_SECRET = process.env.JWT_SECRET || 'your_secret_key_change_in_production';

// ===== MIDDLEWARE HELPERS =====
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access token required' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = user;
    next();
  });
};

// ===== INVENTORY ENDPOINTS =====

/**
 * GET /api/inventory
 * Fetch all blood inventory
 */
app.get('/api/inventory', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT blood_group, units, last_updated FROM inventory ORDER BY FIELD(blood_group, "O+","O-","A+","A-","B+","B-","AB+","AB-")'
    );
    res.json(rows || []);
  } catch (err) {
    console.error('Inventory error:', err);
    res.status(500).json({ error: 'Failed to fetch inventory' });
  }
});

/**
 * GET /api/inventory/:blood_group
 * Fetch specific blood group inventory
 */
app.get('/api/inventory/:blood_group', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT blood_group, units, last_updated FROM inventory WHERE blood_group = ?',
      [req.params.blood_group.toUpperCase()]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Blood group not found' });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error('Inventory fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch inventory' });
  }
});

/**
 * POST /api/inventory/adjust
 * Manually adjust inventory (admin only)
 */
app.post('/api/inventory/adjust', authenticateToken, async (req, res) => {
  const { blood_group, units } = req.body;
  if (!blood_group || typeof units !== 'number') {
    return res.status(400).json({ error: 'Missing or invalid fields' });
  }
  try {
    await pool.query(
      'INSERT INTO inventory (blood_group, units) VALUES (?, ?) ON DUPLICATE KEY UPDATE units = ?',
      [blood_group.toUpperCase(), units, units]
    );
    res.json({ message: 'Inventory updated successfully' });
  } catch (err) {
    console.error('Inventory adjust error:', err);
    res.status(500).json({ error: 'Failed to adjust inventory' });
  }
});

// ===== DONOR ENDPOINTS =====

/**
 * POST /api/donors
 * Register a new donor and update inventory
 */
app.post('/api/donors', async (req, res) => {
  const { name, phone, email, blood_group, city, units = 1 } = req.body;

  // Validation
  if (!name || !phone || !email || !blood_group || !city) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email format' });
  }

  if (!/^\d{10,}$/.test(phone.replace(/\D/g, ''))) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  if (parseInt(units) < 1) {
    return res.status(400).json({ error: 'Units must be at least 1' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Insert donor record
    await conn.query(
      'INSERT INTO donors (name, phone, email, blood_group, city, last_donated) VALUES (?, ?, ?, ?, ?, CURDATE())',
      [name.trim(), phone.trim(), email.trim(), blood_group.toUpperCase(), city.trim()]
    );

    // Update inventory
    await conn.query(
      'INSERT INTO inventory (blood_group, units) VALUES (?, ?) ON DUPLICATE KEY UPDATE units = units + VALUES(units)',
      [blood_group.toUpperCase(), parseInt(units)]
    );

    await conn.commit();
    res.status(201).json({
      message: '✓ Thank you for donating! Your contribution helps save lives.',
      units: parseInt(units)
    });
  } catch (err) {
    await conn.rollback();
    console.error('Donor registration error:', err);
    res.status(500).json({ error: 'Failed to register donor' });
  } finally {
    conn.release();
  }
});

/**
 * GET /api/donors
 * Fetch all donors (admin only)
 */
app.get('/api/donors', authenticateToken, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name, phone, email, blood_group, city, last_donated, created_at FROM donors ORDER BY created_at DESC LIMIT 100'
    );
    res.json(rows || []);
  } catch (err) {
    console.error('Donors fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch donors' });
  }
});

// ===== REQUEST/RECEIVER ENDPOINTS =====

/**
 * POST /api/requests
 * Submit a blood request
 */
app.post('/api/requests', async (req, res) => {
  const { name, phone, blood_group, units_needed = 1, city } = req.body;

  // Validation
  if (!name || !phone || !blood_group || !city) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (!/^\d{10,}$/.test(phone.replace(/\D/g, ''))) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  if (parseInt(units_needed) < 1) {
    return res.status(400).json({ error: 'Units needed must be at least 1' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Check inventory
    const [invRows] = await conn.query(
      'SELECT units FROM inventory WHERE blood_group = ? FOR UPDATE',
      [blood_group.toUpperCase()]
    );

    const available = (invRows[0] && invRows[0].units) || 0;
    let status = 'pending';

    if (available >= parseInt(units_needed)) {
      // Deduct from inventory
      await conn.query(
        'UPDATE inventory SET units = units - ? WHERE blood_group = ?',
        [parseInt(units_needed), blood_group.toUpperCase()]
      );
      status = 'fulfilled';
    }

    // Create request record
    const [result] = await conn.query(
      'INSERT INTO requests (name, phone, blood_group, units_needed, city, status) VALUES (?, ?, ?, ?, ?, ?)',
      [name.trim(), phone.trim(), blood_group.toUpperCase(), parseInt(units_needed), city.trim(), status]
    );

    await conn.commit();

    const message = status === 'fulfilled'
      ? '✓ Request fulfilled! Blood is being prepared.'
      : '✓ Request submitted. We will match you with donors.';

    res.status(201).json({
      message,
      status,
      request_id: result.insertId
    });
  } catch (err) {
    await conn.rollback();
    console.error('Request creation error:', err);
    res.status(500).json({ error: 'Failed to submit request' });
  } finally {
    conn.release();
  }
});

/**
 * GET /api/requests
 * Fetch requests with optional status filter
 */
app.get('/api/requests', async (req, res) => {
  const { status } = req.query;
  try {
    let query = 'SELECT * FROM requests ORDER BY created_at DESC LIMIT 100';
    let params = [];

    if (status) {
      query = 'SELECT * FROM requests WHERE status = ? ORDER BY created_at DESC LIMIT 100';
      params = [status];
    }

    const [rows] = await pool.query(query, params);
    res.json(rows || []);
  } catch (err) {
    console.error('Requests fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch requests' });
  }
});

/**
 * GET /api/requests/:id
 * Fetch specific request
 */
app.get('/api/requests/:id', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM requests WHERE id = ?',
      [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Request not found' });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error('Request fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch request' });
  }
});

/**
 * PUT /api/requests/:id/status
 * Update request status (admin only)
 */
app.put('/api/requests/:id/status', authenticateToken, async (req, res) => {
  const { status } = req.body;
  const validStatuses = ['pending', 'fulfilled', 'rejected'];

  if (!status || !validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    await pool.query(
      'UPDATE requests SET status = ? WHERE id = ?',
      [status, req.params.id]
    );
    res.json({ message: 'Request status updated' });
  } catch (err) {
    console.error('Request update error:', err);
    res.status(500).json({ error: 'Failed to update request' });
  }
});

// ===== AUTHENTICATION ENDPOINTS =====

/**
 * POST /api/auth/signup
 * Register a new user
 */
app.post('/api/auth/signup', async (req, res) => {
  const { name, email, phone, password, blood_group = null } = req.body;

  // Validation
  if (!name || !email || !phone || !password) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email format' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const conn = await pool.getConnection();
  try {
    // Check if user exists
    const [existingUsers] = await conn.query(
      'SELECT id FROM users WHERE email = ?',
      [email.toLowerCase()]
    );

    if (existingUsers.length > 0) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const [result] = await conn.query(
      'INSERT INTO users (name, email, phone, password_hash, blood_group) VALUES (?, ?, ?, ?, ?)',
      [name.trim(), email.toLowerCase(), phone.trim(), hashedPassword, blood_group]
    );

    const token = jwt.sign(
      { id: result.insertId, email: email.toLowerCase() },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      message: 'Account created successfully',
      user_id: result.insertId,
      name: name,
      token: token
    });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ error: 'Failed to create account' });
  } finally {
    conn.release();
  }
});

/**
 * POST /api/auth/login
 * Login user
 */
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password required' });
  }

  try {
    const [users] = await pool.query(
      'SELECT id, name, email, password_hash FROM users WHERE email = ?',
      [email.toLowerCase()]
    );

    if (users.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = users[0];
    const validPassword = await bcrypt.compare(password, user.password_hash);

    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      message: 'Login successful',
      user_id: user.id,
      name: user.name,
      token: token
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Failed to login' });
  }
});

/**
 * GET /api/auth/me
 * Get current user info
 */
app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const [users] = await pool.query(
      'SELECT id, name, email, phone, blood_group, created_at FROM users WHERE id = ?',
      [req.user.id]
    );

    if (users.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(users[0]);
  } catch (err) {
    console.error('Auth user error:', err);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// ===== HEALTH CHECK =====
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// ===== ERROR HANDLING =====
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// ===== SERVER START =====
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🩸 Blood Bank Server running on http://localhost:${PORT}`);
  console.log(`Database: ${process.env.DB_NAME || 'blood_bank'}`);
});

module.exports = app;
