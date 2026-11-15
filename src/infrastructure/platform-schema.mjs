import { extractProductKey } from '../domain/messages.mjs';
export function migratePlatform(db) {
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE version=3').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE destination_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        start_minute INTEGER NOT NULL DEFAULT 480, end_minute INTEGER NOT NULL DEFAULT 1320,
        interval_minutes INTEGER NOT NULL DEFAULT 60, revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE topics (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, keywords TEXT NOT NULL,
        min_cents INTEGER NOT NULL DEFAULT 0, max_cents INTEGER,
        stores TEXT NOT NULL, group_ids TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE store_connections (
        marketplace TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'unconfigured',
        last_error TEXT NOT NULL DEFAULT '', validated_at TEXT, last_seen_at TEXT
      ) STRICT;
      INSERT INTO store_connections(marketplace) VALUES('mercadolivre'),('amazon'),('shopee');
      CREATE TABLE browser_jobs (
        id INTEGER PRIMARY KEY, marketplace TEXT NOT NULL, kind TEXT NOT NULL,
        payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL, leased_until TEXT, result TEXT, error TEXT,
        delivery_id INTEGER, topic_id INTEGER
      ) STRICT;
      CREATE INDEX idx_browser_jobs_state ON browser_jobs(state,created_at);
      CREATE TABLE platform_observations (
        marketplace TEXT NOT NULL, product_key TEXT NOT NULL, variant TEXT NOT NULL,
        product_url TEXT NOT NULL, price_cents INTEGER NOT NULL, stock_status TEXT NOT NULL,
        observed_at TEXT NOT NULL, price_condition TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'product',
        PRIMARY KEY(marketplace,product_key,variant)
      ) STRICT;
      CREATE TABLE offer_topics (
        offer_id INTEGER NOT NULL REFERENCES offers(id), topic_id INTEGER NOT NULL REFERENCES topics(id),
        PRIMARY KEY(offer_id,topic_id)
      ) STRICT;
      CREATE TABLE platform_review_batches (
        id TEXT PRIMARY KEY, token TEXT NOT NULL, snapshot TEXT NOT NULL,
        created_at TEXT NOT NULL, completed_at TEXT, result TEXT
      ) STRICT;
      ALTER TABLE offers ADD COLUMN discarded_at TEXT;
      ALTER TABLE deliveries ADD COLUMN group_revision INTEGER;
      ALTER TABLE deliveries ADD COLUMN refresh_job_id INTEGER;
      ALTER TABLE deliveries ADD COLUMN sent_price_cents INTEGER;
      CREATE INDEX idx_delivery_destination ON deliveries(destination,state,next_attempt_at);
    `);
    const id = db.prepare("SELECT value FROM settings WHERE key='whatsapp_group_id'").get()?.value;
    const name = db
      .prepare("SELECT value FROM settings WHERE key='whatsapp_group_name'")
      .get()?.value;
    if (id) db.prepare('INSERT INTO destination_groups(id,name) VALUES(?,?)').run(id, name || id);
    db.prepare('INSERT INTO schema_migrations VALUES(3,?)').run(new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Version 4: one operation control and one group authorization.
// Keeps the most restrictive state of the former controls and never widens destinations.
export function migrateOperation(db) {
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE version=4').get()) return;
  const setting = (key) => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  db.exec('BEGIN IMMEDIATE');
  try {
    const active =
      setting('automatic_enabled') === 'true' &&
      setting('search_enabled') === 'true' &&
      setting('publication_paused') === 'false';
    let authorized = [];
    try {
      authorized = JSON.parse(setting('automatic_groups') || '[]');
    } catch {
      authorized = [];
    }
    if (!Array.isArray(authorized)) authorized = [];
    for (const group of db.prepare('SELECT id,enabled FROM destination_groups').all())
      if (group.enabled && !authorized.includes(group.id))
        db.prepare('UPDATE destination_groups SET enabled=0,revision=revision+1 WHERE id=?').run(
          group.id,
        );
    db.prepare(
      "UPDATE deliveries SET state='cancelled',last_error=? WHERE state='queued' AND mode!='automatic'",
    ).run('Aprovação manual removida nesta versão; este envio não foi realizado.');
    db.prepare(
      "INSERT INTO settings(key,value) VALUES('operation_active',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(String(active));
    db.prepare('INSERT INTO schema_migrations VALUES(4,?)').run(new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Version 5: one row per browser read with the decision taken and why, for auditing.
// Reads done before this version are rebuilt from the jobs and observations still stored.
export function migrateReads(db) {
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE version=5').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE product_reads (
        id INTEGER PRIMARY KEY, recorded_at TEXT NOT NULL, job_id INTEGER, kind TEXT NOT NULL,
        topic_id INTEGER, marketplace TEXT NOT NULL, product_key TEXT NOT NULL DEFAULT '',
        variant TEXT NOT NULL DEFAULT '', product_url TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '', price_cents INTEGER, price_condition TEXT NOT NULL DEFAULT '',
        stock_status TEXT NOT NULL DEFAULT '', affiliate_url TEXT NOT NULL DEFAULT '',
        offer_id INTEGER, decision TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
        diagnostics TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE INDEX idx_product_reads_decision ON product_reads(decision,id);
    `);
    const jobs = db
      .prepare(
        "SELECT * FROM browser_jobs WHERE state IN ('done','failed') AND kind IN ('product','validate','refresh') ORDER BY id",
      )
      .all();
    const insert = db.prepare(
      `INSERT INTO product_reads(recorded_at,job_id,kind,topic_id,marketplace,product_key,variant,product_url,title,price_cents,price_condition,stock_status,affiliate_url,offer_id,decision,reason,diagnostics)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'{"rebuilt":true}')`,
    );
    for (const job of jobs) {
      const url = JSON.parse(job.payload).productUrl || '';
      const at = JSON.parse(job.result || '{}').completedAt || job.created_at;
      let key = '';
      try {
        key = extractProductKey(job.marketplace, url) || '';
      } catch {
        key = '';
      }
      if (job.state === 'failed') {
        insert.run(
          at,
          job.id,
          job.kind,
          job.topic_id,
          job.marketplace,
          key,
          '',
          url,
          '',
          null,
          '',
          '',
          '',
          null,
          'failed',
          job.error || 'Leitura não concluída',
        );
        continue;
      }
      const observation = db
        .prepare(
          'SELECT * FROM platform_observations WHERE marketplace=? AND product_key=? ORDER BY observed_at DESC LIMIT 1',
        )
        .get(job.marketplace, key);
      const offer = db
        .prepare(
          "SELECT * FROM offers WHERE marketplace=? AND product_key=? AND source='browser' ORDER BY id LIMIT 1",
        )
        .get(job.marketplace, key);
      const topic = job.topic_id && db.prepare('SELECT * FROM topics WHERE id=?').get(job.topic_id);
      const price = observation?.price_cents ?? offer?.price_cents ?? null;
      const outOfRange =
        topic &&
        price != null &&
        (price < topic.min_cents || (topic.max_cents !== null && price > topic.max_cents));
      const reason = offer
        ? 'Oferta registrada'
        : !observation
          ? 'Sem dados da leitura'
          : observation.stock_status !== 'available'
            ? observation.stock_status === 'unavailable'
              ? 'Produto indisponível'
              : 'Estoque não confirmado na página'
            : outOfRange
              ? 'Preço fora da faixa do tema'
              : 'Sem oferta';
      insert.run(
        at,
        job.id,
        job.kind,
        job.topic_id,
        job.marketplace,
        key,
        observation?.variant || offer?.variant || '',
        url,
        offer?.title || '',
        price,
        observation?.price_condition || '',
        observation?.stock_status || '',
        offer?.affiliate_url || '',
        offer?.id ?? null,
        offer ? 'offer' : 'discarded',
        `${reason} (reconstruído de versão anterior)`,
      );
    }
    db.prepare('INSERT INTO schema_migrations VALUES(5,?)').run(new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Version 6: reads rebuilt by version 5 from connection tests and pre-send refreshes were
// labelled as offers or discards; live reads of those kinds carry the kind as decision.
export function migrateRebuiltReads(db) {
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE version=6').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      "UPDATE product_reads SET decision=kind WHERE kind IN ('validate','refresh') AND decision IN ('offer','discarded') AND json_extract(diagnostics,'$.rebuilt')=1",
    ).run();
    db.prepare('INSERT INTO schema_migrations VALUES(6,?)').run(new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Highest version applied by the migrations above. Bump it with every new migration: the
// store copies the database before applying anything newer than what it holds.
export const SCHEMA_VERSION = 6;
