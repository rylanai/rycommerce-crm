const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;

const NOTES_TEMPLATE = 'Asking: \nOffered: \nDispo: \nNotes: ';

async function notifySlack(lead) {
  if (!SLACK_WEBHOOK_URL) return;
  try {
    await fetch(SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `🏠 *New Lead!*\n*Name:* ${lead.first_name} ${lead.last_name}\n*Phone:* ${lead.phone}\n*Email:* ${lead.email}\n*Address:* ${lead.property_address}\n*Timeline:* ${lead.timeline}\n*Repairs:* ${lead.repairs}\n*Reason:* ${lead.sell_reason}\n*Source:* ${(lead.source || 'meta').toUpperCase()}`,
      }),
    });
  } catch (err) {
    console.error('Slack notification failed:', err);
  }
}

const app = express();
app.use(cors());
// Contract uploads are base64 and run several hundred KB — the default 100kb JSON
// limit rejected them with 413. Mounted before the global parser; body-parser skips
// a second parse once req.body is set, so every other route keeps the 100kb default.
app.use('/api/rundocs', express.json({ limit: '12mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

const initDB = async () => {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS custom_stages (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        position INTEGER NOT NULL
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        first_name VARCHAR(255),
        last_name VARCHAR(255),
        email VARCHAR(255),
        phone VARCHAR(50),
        property_address TEXT,
        wants_to_sell VARCHAR(10),
        timeline VARCHAR(50),
        repairs VARCHAR(100),
        sell_reason VARCHAR(100),
        stage VARCHAR(50) DEFAULT 'New Lead',
        source VARCHAR(50) DEFAULT 'meta',
        utm_campaign VARCHAR(255),
        utm_source VARCHAR(255),
        sub_id_1 VARCHAR(255),
        sub_id_2 VARCHAR(255),
        sub_id_3 VARCHAR(255),
        sub_id_4 VARCHAR(255),
        sub_id_5 VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    // Add last_followed_up column if it doesn't exist
    await client.query(`
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_followed_up TIMESTAMP;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS notes TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS dispo_price NUMERIC;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS offer_price NUMERIC;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS value NUMERIC;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS deal_type VARCHAR(1);
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS extra_data JSONB;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS not_answering_since TIMESTAMP;
    `);
    // Leads already parked in "Not Answering" when this column shipped have no entry
    // stamp — start their follow-up rotation now so they all begin on the with-address
    // message instead of landing at a random point in the cycle.
    await client.query(`
      UPDATE leads SET not_answering_since = NOW()
       WHERE stage ILIKE '%not answering%' AND not_answering_since IS NULL;
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS templates (
        id VARCHAR(64) PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await client.query(`
      ALTER TABLE templates ADD COLUMN IF NOT EXISTS category VARCHAR(64);
    `);
    // eNovate run board. One row holds the whole board as JSON — single operator, so
    // per-deal rows would buy nothing. rev increments on every write so a device can
    // tell whether the server has moved past what it last saw.
    await client.query(`
      CREATE TABLE IF NOT EXISTS runboard (
        id VARCHAR(32) PRIMARY KEY,
        data JSONB NOT NULL,
        rev INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    // Contracts uploaded against a run. Kept out of the runboard JSON on purpose —
    // that document is written in full on every board change and a few PDFs would
    // turn every keystroke into a multi-megabyte write.
    await client.query(`
      CREATE TABLE IF NOT EXISTS rundocs (
        id VARCHAR(40) PRIMARY KEY,
        deal_id VARCHAR(40),
        name TEXT NOT NULL,
        mime VARCHAR(120) NOT NULL,
        bytes BYTEA NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('Database initialized');
  } finally {
    client.release();
  }
};

// POST /api/leads — create a new lead
app.post('/api/leads', async (req, res) => {
  try {
    const {
      first_name, last_name, email, phone, property_address,
      wants_to_sell, timeline, repairs, sell_reason,
      source, utm_campaign, utm_source,
      sub_id_1, sub_id_2, sub_id_3, sub_id_4, sub_id_5,
      stage, notes
    } = req.body;

    // Get the first column name from saved order, fallback to 'New Lead'
    let defaultStage = 'New Lead';
    try {
      const orderResult = await pool.query("SELECT value FROM settings WHERE key = 'column_order'");
      if (orderResult.rows.length > 0) {
        const order = JSON.parse(orderResult.rows[0].value);
        if (order && order.length > 0) {
          defaultStage = order[0];
        }
      }
    } catch (e) { /* use default */ }

    // Honor stage/notes when explicitly provided, else use defaults.
    const finalStage = (typeof stage === 'string' && stage.trim()) ? stage : defaultStage;
    const finalNotes = (typeof notes === 'string' && notes.length) ? notes : NOTES_TEMPLATE;

    const result = await pool.query(
      `INSERT INTO leads (
        first_name, last_name, email, phone, property_address,
        wants_to_sell, timeline, repairs, sell_reason,
        stage, source, utm_campaign, utm_source,
        sub_id_1, sub_id_2, sub_id_3, sub_id_4, sub_id_5, notes
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      RETURNING *`,
      [first_name, last_name, email, phone, property_address,
       wants_to_sell, timeline, repairs, sell_reason,
       finalStage, source || 'meta', utm_campaign, utm_source,
       sub_id_1, sub_id_2, sub_id_3, sub_id_4, sub_id_5, finalNotes]
    );

    const newLead = result.rows[0];
    res.status(201).json(newLead);
    // a lead saved straight into Dead (the Meta form's "listed with an agent" DQ) is not a new lead
    if (!/^dead/i.test(finalStage)) notifySlack(newLead);
  } catch (err) {
    console.error('Error creating lead:', err);
    res.status(500).json({ error: 'Failed to create lead' });
  }
});

// JV Tek's PL tab (Rylan 11/30: "make the leads that come in from them morph into our sales process and go into jv tek"): tell
// JV Tek the new lead's id; it reads the lead back from GET /api/leads/propertyleads?id= and texts them like a Meta lead.
// Nothing secret travels — JV Tek never trusts the ping, and it also catches up once a minute on its own.
const JVTEK_PL_URL = process.env.JVTEK_PL_URL || 'https://spencers-list.vercel.app/api/pl-inbound';
function pingJvTekPl(id) {
  fetch(JVTEK_PL_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ crm_id: id }),
                        signal: AbortSignal.timeout(15000) })
    .then((r) => r.text().then((t) => console.log('[propertyleads] JV Tek:', r.status, t.slice(0, 200))))
    .catch((e) => console.error('[propertyleads] JV Tek ping failed (it catches up within a minute):', String(e)));
}

// GET /api/leads/propertyleads?after=<id> | ?id=<id> — the PL leads JV Tek pulls (oldest first, 50 at a time)
app.get('/api/leads/propertyleads', async (req, res) => {
  try {
    const id = parseInt(req.query.id, 10), after = parseInt(req.query.after, 10);
    const r = Number.isFinite(id)
      ? await pool.query("SELECT * FROM leads WHERE id = $1 AND source = 'propertyleads'", [id])
      : await pool.query("SELECT * FROM leads WHERE source = 'propertyleads' AND id > $1 ORDER BY id LIMIT 50", [Number.isFinite(after) ? after : 0]);
    res.json(r.rows);
  } catch (err) {
    console.error('Error reading propertyleads:', err);
    res.status(500).json({ error: 'Failed to read leads' });
  }
});

// POST /api/leads/propertyleads — webhook ingest from PropertyLeads.com
// Optional auth: if PROPERTYLEADS_WEBHOOK_TOKEN is set, require ?token= match.
app.post('/api/leads/propertyleads', async (req, res) => {
  try {
    const expectedToken = process.env.PROPERTYLEADS_WEBHOOK_TOKEN;
    if (expectedToken && req.query.token !== expectedToken) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    // Log content-type, query, and body so we can see exactly what PL sent
    console.log('[propertyleads] content-type:', req.headers['content-type']);
    console.log('[propertyleads] query:', JSON.stringify(req.query));
    console.log('[propertyleads] body:', JSON.stringify(req.body));

    // Merge body + query so we catch leads delivered as either POST body OR GET-style query params
    const p = { ...(req.query || {}), ...(req.body || {}) };
    const pick = (...keys) => {
      for (const k of keys) {
        if (p[k] !== undefined && p[k] !== null && p[k] !== '') return p[k];
      }
      return '';
    };

    let first_name = pick('First_Name', 'First Name', 'first_name', 'firstName', 'fname', 'first');
    let last_name = pick('Last_Name', 'Last Name', 'last_name', 'lastName', 'lname', 'last');
    if (!first_name && !last_name) {
      const full = pick('name', 'full_name', 'fullName', 'contact_name');
      if (full) {
        const parts = String(full).trim().split(/\s+/);
        first_name = parts[0] || '';
        last_name = parts.slice(1).join(' ');
      }
    }

    const email = pick('Email', 'email', 'email_address', 'emailAddress');
    const phone = pick('Primary_Phone', 'Primary Phone', 'phone', 'phone_number', 'phoneNumber', 'phone1', 'mobile', 'cell');

    const street = pick('Property_Address', 'Property Address', 'property_address', 'propertyAddress', 'address', 'street_address', 'streetAddress', 'street', 'address1', 'address_line_1');
    const city = pick('City', 'city');
    const state = pick('State', 'state', 'region');
    const zip = pick('Zip', 'zip', 'zipcode', 'zip_code', 'postal_code', 'postalCode');
    const county = pick('County', 'county');
    let property_address = [street, city, state, zip].filter(Boolean).join(', ');
    if (!property_address) property_address = street || '';

    const timeline = pick('Time_Frame_To_Sell', 'Time Frame To Sell', 'timeline', 'time_frame', 'timeframe');
    const repairs = pick('Repairs_Maintenance_Needed', 'Repairs Maintenance Needed', 'repairs', 'condition', 'property_condition');
    const sell_reason = pick('Reason_for_Selling', 'Reason_For_Selling', 'Reason For Selling', 'sell_reason', 'reason', 'motivation', 'why_selling');
    const wants_to_sell = pick('wants_to_sell', 'interested') || 'yes';

    const askingPrice = pick('Asking_Price', 'Asking Price', 'asking_price');
    const ownedHowLong = pick('How_Long_Owned_Property', 'How Long Owned Property', 'how_long_owned');
    const livingInHouse = pick('Anyone_Living_In_House', 'Anyone Living In House', 'anyone_living_in_house');
    const comments = pick('Comments', 'comments');
    const leadCost = pick('Lead_Cost', 'Lead Cost', 'lead_cost');
    const leadId = pick('Lead_ID', 'Lead ID', 'lead_id');
    const dateCreated = pick('Date_Created', 'Date Created', 'date_created');

    // PL extras intentionally not written to notes — keep card compact and
    // matching the existing layout. Reference unused vars to satisfy linter.
    void askingPrice; void ownedHowLong; void livingInHouse; void county;
    void leadCost; void leadId; void dateCreated; void comments;

    const notes = NOTES_TEMPLATE;

    let defaultStage = 'New Lead';
    try {
      const orderResult = await pool.query("SELECT value FROM settings WHERE key = 'column_order'");
      if (orderResult.rows.length > 0) {
        const order = JSON.parse(orderResult.rows[0].value);
        if (order && order.length > 0) defaultStage = order[0];
      }
    } catch (e) { /* use default */ }

    // PL's own fields (asking price, how long owned, occupancy, comments, lead id / cost, the address parts) are kept in
    // extra_data so JV Tek's PL tab can show them (Rylan 11/30)
    const result = await pool.query(
      `INSERT INTO leads (
        first_name, last_name, email, phone, property_address,
        wants_to_sell, timeline, repairs, sell_reason,
        stage, source, notes, extra_data
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING *`,
      [first_name, last_name, email, phone, property_address,
       wants_to_sell, timeline, repairs, sell_reason,
       defaultStage, 'propertyleads', notes, JSON.stringify(p)]
    );

    const newLead = result.rows[0];
    res.status(201).json(newLead);
    notifySlack(newLead);
    pingJvTekPl(newLead.id);
  } catch (err) {
    console.error('Error creating propertyleads lead:', err);
    res.status(500).json({ error: 'Failed to create lead' });
  }
});

// POST /api/leads/speedtolead — webhook ingest from Speed to Lead.
// Auth: token must match SPEEDTOLEAD_TOKEN (falls back to the baked-in key).
// Token accepted via ?token=, x-api-key header, Authorization: Bearer, or body.
app.post('/api/leads/speedtolead', async (req, res) => {
  try {
    const expectedToken = process.env.SPEEDTOLEAD_TOKEN ||
      'a97570a95ddb7d468862c01b8ac4753571a7d8732d71fd06feae06e10719e628';
    const auth = req.headers['authorization'] || '';
    const provided = req.query.token
      || req.headers['x-api-key']
      || (auth.startsWith('Bearer ') ? auth.slice(7) : '')
      || (req.body && (req.body.token || req.body.api_key));
    if (provided !== expectedToken) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    console.log('[speedtolead] content-type:', req.headers['content-type']);
    console.log('[speedtolead] query:', JSON.stringify(req.query));
    console.log('[speedtolead] body:', JSON.stringify(req.body));

    // Merge body + query so we catch leads delivered as POST body OR query params.
    const p = { ...(req.query || {}), ...(req.body || {}) };
    const pick = (...keys) => {
      for (const k of keys) {
        if (p[k] !== undefined && p[k] !== null && p[k] !== '') return p[k];
      }
      return '';
    };

    let first_name = pick('First_Name', 'First Name', 'first_name', 'firstName', 'fname', 'first');
    let last_name = pick('Last_Name', 'Last Name', 'last_name', 'lastName', 'lname', 'last');
    if (!first_name && !last_name) {
      const full = pick('name', 'full_name', 'fullName', 'contact_name');
      if (full) {
        const parts = String(full).trim().split(/\s+/);
        first_name = parts[0] || '';
        last_name = parts.slice(1).join(' ');
      }
    }

    const email = pick('Email', 'email', 'email_address', 'emailAddress');
    const phone = pick('Phone', 'Primary_Phone', 'Primary Phone', 'phone', 'phone_number', 'phoneNumber', 'phone1', 'mobile', 'cell');

    const street = pick('Property_Address', 'Property Address', 'property_address', 'propertyAddress', 'address', 'street_address', 'streetAddress', 'street', 'address1', 'address_line_1');
    const city = pick('City', 'city');
    const state = pick('State', 'state', 'region');
    const zip = pick('Zip', 'zip', 'zipcode', 'zip_code', 'postal_code', 'postalCode');
    // Speed to Lead sends the FULL address in `street` AND redundant city/state/zip.
    // If `street` already looks complete (contains a comma → "street, city, ST zip"),
    // use it as-is; otherwise assemble from the parts. Prevents the duplicated
    // "123 Main St, City, ST 00000, city, ST, 00000" that was showing in texts.
    let property_address;
    if (street && String(street).includes(',')) {
      property_address = String(street).trim();
    } else {
      property_address = [street, city, state, zip].filter(Boolean).join(', ');
    }
    if (!property_address) property_address = street || '';

    const timeline = pick('Time_Frame_To_Sell', 'timeline', 'time_frame', 'timeframe');
    const repairs = pick('Repairs', 'repairs', 'condition', 'property_condition');
    const sell_reason = pick('Reason_for_Selling', 'sell_reason', 'reason', 'motivation', 'why_selling');
    const wants_to_sell = pick('wants_to_sell', 'interested') || 'yes';

    // Land the lead in the FIRST column of the PPL V2 tab specifically — that's the tab
    // these leads live in, and its column list is edited independently of the global
    // column_order. Deleting a column there must not orphan new leads into a stage the
    // tab no longer renders. Falls back to the global order, then a literal.
    let defaultStage = 'New Lead';
    try {
      const uiResult = await pool.query("SELECT value FROM settings WHERE key = 'ui_state'");
      const tabStages = uiResult.rows.length
        ? (JSON.parse(uiResult.rows[0].value) || {}).tabStages
        : null;
      const v2 = tabStages && tabStages['PPL V2'];
      if (Array.isArray(v2) && v2.length > 0) defaultStage = v2[0];
      else {
        const orderResult = await pool.query("SELECT value FROM settings WHERE key = 'column_order'");
        if (orderResult.rows.length > 0) {
          const order = JSON.parse(orderResult.rows[0].value);
          if (order && order.length > 0) defaultStage = order[0];
        }
      }
    } catch (e) { /* use default */ }
    console.log('[speedtolead] landing stage:', JSON.stringify(defaultStage));

    // Keep EVERY question/answer Speed to Lead sends, not just the mapped columns,
    // so the lead card can show the full questionnaire. Secrets and fields already
    // promoted to real columns are stripped so the card isn't a wall of duplicates.
    const SKIP = new Set(['token', 'api_key', 'apikey', 'x-api-key']);
    const MAPPED = new Set([
      'First_Name','First Name','first_name','firstName','fname','first',
      'Last_Name','Last Name','last_name','lastName','lname','last',
      'name','full_name','fullName','contact_name',
      'Email','email','email_address','emailAddress',
      'Phone','Primary_Phone','Primary Phone','phone','phone_number','phoneNumber','phone1','mobile','cell',
      'Property_Address','Property Address','property_address','propertyAddress','address',
      'street_address','streetAddress','street','address1','address_line_1',
    ]);
    const extra = {};
    for (const [k, v] of Object.entries(p)) {
      if (SKIP.has(String(k).toLowerCase()) || MAPPED.has(k)) continue;
      if (v === undefined || v === null || v === '') continue;
      extra[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
    const extra_data = Object.keys(extra).length ? JSON.stringify(extra) : null;

    const result = await pool.query(
      `INSERT INTO leads (
        first_name, last_name, email, phone, property_address,
        wants_to_sell, timeline, repairs, sell_reason,
        stage, source, notes, extra_data
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING *`,
      [first_name, last_name, email, phone, property_address,
       wants_to_sell, timeline, repairs, sell_reason,
       defaultStage, 'pplv2', NOTES_TEMPLATE, extra_data]
    );

    const newLead = result.rows[0];
    res.status(201).json(newLead);
    notifySlack(newLead);
  } catch (err) {
    console.error('Error creating speedtolead lead:', err);
    res.status(500).json({ error: 'Failed to create lead' });
  }
});

// POST /api/leads/motivatedsellers — webhook ingest from MotivatedSellers.com
app.post('/api/leads/motivatedsellers', async (req, res) => {
  try {
    const expectedToken = process.env.MOTIVATEDSELLERS_WEBHOOK_TOKEN;
    if (expectedToken && req.query.token !== expectedToken) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    console.log('[motivatedsellers] content-type:', req.headers['content-type']);
    console.log('[motivatedsellers] query:', JSON.stringify(req.query));
    console.log('[motivatedsellers] body:', JSON.stringify(req.body));

    const p = { ...(req.query || {}), ...(req.body || {}) };
    const pick = (...keys) => {
      for (const k of keys) {
        if (p[k] !== undefined && p[k] !== null && p[k] !== '') return p[k];
      }
      return '';
    };

    const first_name = pick('first_name');
    const last_name = pick('last_name');
    const email = pick('email_address', 'email');
    const phone = pick('phone');

    const street = pick('address');
    const address2 = pick('address_2');
    const city = pick('city');
    const state = pick('state');
    const zip = pick('zip_code', 'zipcode');
    const property_address = [
      [street, address2].filter(Boolean).join(' '),
      city,
      state,
      zip,
    ].filter(Boolean).join(', ');

    const timeline = pick('timeframe');
    const wants_to_sell = 'yes';

    void pick('county'); void pick('bedrooms'); void pick('bathrooms');
    void pick('estimated_value'); void pick('price'); void pick('lead_id'); void pick('account');

    let defaultStage = 'New Lead';
    try {
      const orderResult = await pool.query("SELECT value FROM settings WHERE key = 'column_order'");
      if (orderResult.rows.length > 0) {
        const order = JSON.parse(orderResult.rows[0].value);
        if (order && order.length > 0) defaultStage = order[0];
      }
    } catch (e) { /* use default */ }

    const result = await pool.query(
      `INSERT INTO leads (
        first_name, last_name, email, phone, property_address,
        wants_to_sell, timeline, repairs, sell_reason,
        stage, source, notes
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      RETURNING *`,
      [first_name, last_name, email, phone, property_address,
       wants_to_sell, timeline, '', '',
       defaultStage, 'motivatedsellers', NOTES_TEMPLATE]
    );

    const newLead = result.rows[0];
    res.status(201).json(newLead);
    notifySlack(newLead);
  } catch (err) {
    console.error('Error creating motivatedsellers lead:', err);
    res.status(500).json({ error: 'Failed to create lead' });
  }
});

// GET /api/leads — get all leads
app.get('/api/leads', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM leads ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching leads:', err);
    res.status(500).json({ error: 'Failed to fetch leads' });
  }
});

const isNotAnsweringStage = (s) => (s || '').toLowerCase().includes('not answering');

// What not_answering_since should become when a lead moves to `newStage`. The CRM card
// uses this stamp to alternate the prefilled follow-up text every 9 hours (with the
// address, then without, then with...). Stamped on entry, kept while the lead stays put
// (a drag within the column shouldn't restart it), and cleared on the way out so a lead
// that leaves and later comes back starts the rotation over.
const nextNotAnsweringSince = (prevStage, newStage, current) => {
  if (!isNotAnsweringStage(newStage)) return null;
  if (isNotAnsweringStage(prevStage) && current) return current;
  return new Date();
};

// PATCH /api/leads/:id/stage — update pipeline stage
app.patch('/api/leads/:id/stage', async (req, res) => {
  try {
    const { id } = req.params;
    const { stage } = req.body;
    const prev = await pool.query(
      'SELECT stage, not_answering_since FROM leads WHERE id = $1', [id]
    );
    if (prev.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found' });
    }
    const result = await pool.query(
      'UPDATE leads SET stage = $1, not_answering_since = $2 WHERE id = $3 RETURNING *',
      [stage, nextNotAnsweringSince(prev.rows[0].stage, stage, prev.rows[0].not_answering_since), id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error updating stage:', err);
    res.status(500).json({ error: 'Failed to update stage' });
  }
});

// PATCH /api/leads/:id — update any lead field
app.patch('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const allowedFields = [
      'first_name', 'last_name', 'email', 'phone', 'property_address',
      'wants_to_sell', 'timeline', 'repairs', 'sell_reason', 'stage',
      'source', 'utm_campaign', 'utm_source',
      'sub_id_1', 'sub_id_2', 'sub_id_3', 'sub_id_4', 'sub_id_5',
      'last_followed_up', 'notes', 'dispo_price', 'offer_price', 'value', 'deal_type',
      // Writable so the follow-up rotation can be re-phased by hand (flip a lead to the
      // other message and restart its countdown) without dragging it out of the column.
      'not_answering_since'
    ];
    const fields = req.body;
    let keys = Object.keys(fields).filter(k => allowedFields.includes(k));
    // A stage move derives the stamp itself further down; a client value would collide
    // into two assignments of the same column, so the server's wins.
    if (keys.includes('stage')) keys = keys.filter(k => k !== 'not_answering_since');
    if (keys.length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    const updates = keys.map(k => [k, fields[k]]);
    // Keep the Not Answering entry stamp in sync when this route is the one moving the stage.
    if (keys.includes('stage')) {
      const prev = await pool.query(
        'SELECT stage, not_answering_since FROM leads WHERE id = $1', [id]
      );
      if (prev.rows.length === 0) {
        return res.status(404).json({ error: 'Lead not found' });
      }
      updates.push(['not_answering_since',
        nextNotAnsweringSince(prev.rows[0].stage, fields.stage, prev.rows[0].not_answering_since)]);
    }

    const setClauses = updates.map(([key], i) => `"${key}" = $${i + 1}`);
    const values = updates.map(([, value]) => value);
    values.push(id);

    const result = await pool.query(
      `UPDATE leads SET ${setClauses.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error updating lead:', err);
    res.status(500).json({ error: 'Failed to update lead' });
  }
});

// DELETE /api/leads/:id — delete a lead
app.delete('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query('DELETE FROM leads WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found' });
    }
    res.json({ message: 'Lead deleted' });
  } catch (err) {
    console.error('Error deleting lead:', err);
    res.status(500).json({ error: 'Failed to delete lead' });
  }
});

// GET /api/stages — get custom stages
app.get('/api/stages', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM custom_stages ORDER BY position ASC');
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching stages:', err);
    res.status(500).json({ error: 'Failed to fetch stages' });
  }
});

// POST /api/stages — create a custom stage
app.post('/api/stages', async (req, res) => {
  try {
    const { name, position } = req.body;
    const result = await pool.query(
      'INSERT INTO custom_stages (name, position) VALUES ($1, $2) RETURNING *',
      [name, position]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('Error creating stage:', err);
    res.status(500).json({ error: 'Failed to create stage' });
  }
});

// PATCH /api/stages/:id — rename a custom stage
app.patch('/api/stages/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;
    const result = await pool.query(
      'UPDATE custom_stages SET name = $1 WHERE id = $2 RETURNING *',
      [name, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Stage not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error renaming stage:', err);
    res.status(500).json({ error: 'Failed to rename stage' });
  }
});

// DELETE /api/stages/:id — delete a custom stage
app.delete('/api/stages/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query('DELETE FROM custom_stages WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Stage not found' });
    }
    res.json({ message: 'Stage deleted' });
  } catch (err) {
    console.error('Error deleting stage:', err);
    res.status(500).json({ error: 'Failed to delete stage' });
  }
});

// GET /api/settings/column-order — get column order
app.get('/api/settings/column-order', async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key = 'column_order'");
    if (result.rows.length === 0) {
      return res.json({ order: null });
    }
    res.json({ order: JSON.parse(result.rows[0].value) });
  } catch (err) {
    console.error('Error fetching column order:', err);
    res.status(500).json({ error: 'Failed to fetch column order' });
  }
});

// PUT /api/settings/column-order — save column order
app.put('/api/settings/column-order', async (req, res) => {
  try {
    const { order } = req.body;
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('column_order', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify(order)]
    );
    res.json({ message: 'Column order saved' });
  } catch (err) {
    console.error('Error saving column order:', err);
    res.status(500).json({ error: 'Failed to save column order' });
  }
});

// GET /api/settings/ui-state — get per-user UI state (tab order + per-tab columns).
// Stored as a single JSON blob under settings key 'ui_state'. Cross-browser sync.
app.get('/api/settings/ui-state', async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key = 'ui_state'");
    if (result.rows.length === 0) {
      return res.json({ state: null });
    }
    res.json({ state: JSON.parse(result.rows[0].value) });
  } catch (err) {
    console.error('Error fetching ui-state:', err);
    res.status(500).json({ error: 'Failed to fetch ui-state' });
  }
});

// PUT /api/settings/ui-state — save the UI state blob
app.put('/api/settings/ui-state', async (req, res) => {
  try {
    const { state } = req.body;
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('ui_state', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify(state)]
    );
    res.json({ message: 'UI state saved' });
  } catch (err) {
    console.error('Error saving ui-state:', err);
    res.status(500).json({ error: 'Failed to save ui-state' });
  }
});

// GET /api/settings/autotext — is the Speed-to-Lead auto-texter enabled? (default true)
app.get('/api/settings/autotext', async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key = 'autotext'");
    const enabled = result.rows.length === 0 ? true : JSON.parse(result.rows[0].value).enabled !== false;
    res.json({ enabled });
  } catch (err) {
    console.error('Error fetching autotext:', err);
    res.status(500).json({ error: 'Failed to fetch autotext' });
  }
});

// PUT /api/settings/autotext — turn the auto-texter on/off  { enabled: bool }
app.put('/api/settings/autotext', async (req, res) => {
  try {
    const enabled = req.body.enabled !== false;
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('autotext', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify({ enabled })]
    );
    res.json({ enabled });
  } catch (err) {
    console.error('Error saving autotext:', err);
    res.status(500).json({ error: 'Failed to save autotext' });
  }
});

// PATCH /api/leads/stage/rename — bulk-update every lead in `from` stage to `to` stage
app.patch('/api/leads/stage/rename', async (req, res) => {
  try {
    const { from, to } = req.body;
    if (!from || !to) return res.status(400).json({ error: 'from + to required' });
    const result = await pool.query(
      'UPDATE leads SET stage = $1 WHERE stage = $2 RETURNING id',
      [to, from]
    );
    res.json({ updated: result.rowCount });
  } catch (err) {
    console.error('Error renaming stage:', err);
    res.status(500).json({ error: 'Failed to rename stage' });
  }
});

// GET /api/templates — return all templates in saved order
app.get('/api/templates', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, title, body, category FROM templates ORDER BY position ASC, updated_at ASC'
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching templates:', err);
    res.status(500).json({ error: 'Failed to fetch templates' });
  }
});

// PUT /api/templates — replace entire template list (array of {id, title, body})
app.put('/api/templates', async (req, res) => {
  const list = Array.isArray(req.body) ? req.body : null;
  if (!list) return res.status(400).json({ error: 'Body must be an array' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM templates');
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || !t.id || typeof t.title !== 'string' || typeof t.body !== 'string') continue;
      const category = (typeof t.category === 'string' && t.category.trim()) ? t.category.slice(0, 64) : null;
      await client.query(
        'INSERT INTO templates (id, title, body, category, position, updated_at) VALUES ($1, $2, $3, $4, $5, NOW())',
        [String(t.id).slice(0, 64), t.title, t.body, category, i]
      );
    }
    await client.query('COMMIT');
    res.json({ saved: list.length });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error saving templates:', err);
    res.status(500).json({ error: 'Failed to save templates' });
  } finally {
    client.release();
  }
});

/* ---------------- eNovate run board ----------------
   Shared state for the eNovate deal board so it is identical on every device.
   Guarded by a shared key: unlike /api/leads these rows are only ever reached by
   eNovate's own server, never straight from a browser. */

const RUNBOARD_KEY = process.env.RUNBOARD_KEY;
const BOARD_ID = 'default';

const boardGuard = (req, res) => {
  if (!RUNBOARD_KEY) {
    res.status(503).json({ error: 'RUNBOARD_KEY is not configured on the API.' });
    return false;
  }
  if (req.get('x-board-key') !== RUNBOARD_KEY) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
};

// GET /api/runboard — current board plus its revision
app.get('/api/runboard', async (req, res) => {
  if (!boardGuard(req, res)) return;
  try {
    const r = await pool.query('SELECT data, rev FROM runboard WHERE id = $1', [BOARD_ID]);
    if (!r.rows.length) return res.json({ data: null, rev: 0 });
    res.json({ data: r.rows[0].data, rev: r.rows[0].rev });
  } catch (err) {
    console.error('Error fetching runboard:', err);
    res.status(500).json({ error: 'Failed to fetch run board' });
  }
});

// PUT /api/runboard — replace the board, bump the revision
app.put('/api/runboard', async (req, res) => {
  if (!boardGuard(req, res)) return;
  const { data } = req.body || {};
  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: 'Body must be { data: {...} }' });
  }
  try {
    const r = await pool.query(
      `INSERT INTO runboard (id, data, rev, updated_at)
       VALUES ($1, $2, 1, NOW())
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, rev = runboard.rev + 1, updated_at = NOW()
       RETURNING rev`,
      [BOARD_ID, JSON.stringify(data)]
    );
    res.json({ rev: r.rows[0].rev });
  } catch (err) {
    console.error('Error saving runboard:', err);
    res.status(500).json({ error: 'Failed to save run board' });
  }
});

// POST /api/rundocs — store a contract against a run
app.post('/api/rundocs', async (req, res) => {
  if (!boardGuard(req, res)) return;
  const { id, dealId, name, mime, data } = req.body || {};
  if (!id || !name || !mime || !data) {
    return res.status(400).json({ error: 'id, name, mime and data are required' });
  }
  try {
    const bytes = Buffer.from(String(data), 'base64');
    await pool.query(
      `INSERT INTO rundocs (id, deal_id, name, mime, bytes) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING`,
      [String(id).slice(0, 40), dealId ? String(dealId).slice(0, 40) : null,
       String(name).slice(0, 300), String(mime).slice(0, 120), bytes]
    );
    res.json({ id, size: bytes.length });
  } catch (err) {
    console.error('Error storing rundoc:', err);
    res.status(500).json({ error: 'Failed to store document' });
  }
});

// GET /api/rundocs/:id — hand the file back for viewing
app.get('/api/rundocs/:id', async (req, res) => {
  if (!boardGuard(req, res)) return;
  try {
    const r = await pool.query('SELECT name, mime, bytes FROM rundocs WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const row = r.rows[0];
    res.json({ name: row.name, mime: row.mime, data: row.bytes.toString('base64') });
  } catch (err) {
    console.error('Error reading rundoc:', err);
    res.status(500).json({ error: 'Failed to read document' });
  }
});

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Rycommerce CRM API' });
});

const PORT = process.env.PORT || 3001;

initDB().then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
