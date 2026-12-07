import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureStock } from '../shared/capture-contract.mjs';
import { localClock } from '../domain/rules.mjs';
import { migrate, inTransaction } from './migrations.mjs';
import { runMigrations, SCHEMA_VERSION } from './platform-schema.mjs';
import { couponPrice } from '../domain/pricing.mjs';
import { normalizeOfferInput, formatOfferMessage } from '../domain/messages.mjs';

function isoNow() {
  return new Date().toISOString();
}
function offerFingerprint(marketplace, productKey, variant, price, final, coupon, rules) {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify([marketplace, productKey, variant, price, final, coupon.toUpperCase(), rules]),
    )
    .digest('hex');
}

export class Store {
  constructor({ dataDir = './data', dbName = 'offers.sqlite' } = {}) {
    this.statements = new Map();
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(this.dataDir, dbName), { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.preMigrationBackup = this.backupBeforeMigration();
    this.migrate();
    this.db.exec(
      "UPDATE deliveries SET state='uncertain', last_error='Processo interrompido durante envio; confira o destino antes de tentar novamente.' WHERE state='sending'",
    );
  }

  migrate() {
    migrate(this.db);
    runMigrations(this.db);
  }

  // Migrations change data (cancel deliveries, disable groups). An existing database older
  // than this code is copied first, outside the daily rotation, so an upgrade can be undone.
  backupBeforeMigration({ dir = path.join(this.dataDir, 'backup') } = {}) {
    if (
      !this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get()
    )
      return null;
    const version = this.db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v ?? 0;
    if (version >= SCHEMA_VERSION) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(dir, `offers-antes-da-v${SCHEMA_VERSION}-${stamp}.sqlite`);
    this.vacuumInto(target);
    return target;
  }

  prepare(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  // The single Start/Pause control. Missing setting means paused: a fresh database never sends.
  operationActive() {
    return this.setting('operation_active', 'false') === 'true';
  }

  setOperation(active) {
    if (typeof active !== 'boolean') throw new Error('invalid_request');
    this.setSetting('operation_active', String(active));
    this.event('operation_changed', null, { active });
  }

  close() {
    this.statements.clear();
    this.db.close();
  }

  // Daily consistent copy of the database (VACUUM INTO), keeping the newest `keep` files.
  backupIfDue({ dir = path.join(this.dataDir, 'backup'), keep = 7, now = Date.now() } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    // Day in Brasília, like the rest of the app (a UTC day would turn at 21:00).
    const day = localClock(now).day;
    const target = path.join(dir, `offers-${day}.sqlite`);
    let created = null;
    if (!fs.existsSync(target)) {
      const partial = `${target}.partial`;
      fs.rmSync(partial, { force: true });
      this.vacuumInto(partial);
      fs.renameSync(partial, target);
      created = target;
    }
    const old = fs
      .readdirSync(dir)
      .filter((name) => /^offers-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name))
      .sort()
      .reverse()
      .slice(keep);
    for (const name of old) fs.rmSync(path.join(dir, name), { force: true });
    return created;
  }

  transaction(work) {
    return inTransaction(this.db, work);
  }

  // Consistent copy of the open database into `target`.
  vacuumInto(target) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    this.db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }

  lastPublication(key, variant = '', destination = null, marketplace = null) {
    return this.prepare(
      `SELECT d.sent_at,COALESCE(d.sent_price_cents,o.final_price_cents,o.price_cents) AS final_price_cents FROM deliveries d JOIN offers o ON o.id=d.offer_id WHERE d.state='sent' AND o.product_key=? AND o.variant=? AND (? IS NULL OR d.destination=?) AND (? IS NULL OR o.marketplace=?) ORDER BY d.sent_at DESC LIMIT 1`,
    ).get(key, variant, destination, destination, marketplace, marketplace);
  }
  sentDeliveries(destination = null) {
    return this.prepare(
      "SELECT sent_at FROM deliveries WHERE state='sent' AND sent_at IS NOT NULL AND (? IS NULL OR destination=?)",
    ).all(destination, destination);
  }
  dailyStats(now = Date.now()) {
    const day = localClock(now).day;
    return {
      day,
      timezone: 'America/Sao_Paulo',
      sent: this.sentDeliveries().filter((row) => localClock(Date.parse(row.sent_at)).day === day)
        .length,
      limit: null,
    };
  }
  cancelDelivery(id) {
    const row = this.prepare('SELECT * FROM deliveries WHERE id=?').get(Number(id));
    if (!row || !['queued', 'failed'].includes(row.state))
      throw new Error('delivery_not_cancellable');
    this.prepare("UPDATE deliveries SET state='cancelled' WHERE id=?").run(row.id);
    this.event('delivery_cancelled', row.offer_id, { deliveryId: row.id });
    return this.prepare('SELECT * FROM deliveries WHERE id=?').get(row.id);
  }
  markUncertain(id, offerId) {
    this.prepare(
      "UPDATE deliveries SET state='uncertain',last_error='Resultado do envio incerto; confira o grupo antes de reenviar.' WHERE id=?",
    ).run(id);
    this.prepare(
      "UPDATE offers SET status='uncertain',last_error='Resultado incerto: confira o grupo.' WHERE id=?",
    ).run(offerId);
    this.event('delivery_uncertain', offerId, { deliveryId: id });
  }
  deferDelivery(id, reason, delay = 900000) {
    this.prepare(
      "UPDATE deliveries SET next_attempt_at=?,last_error=? WHERE id=? AND state='queued'",
    ).run(new Date(Date.now() + delay).toISOString(), reason, id);
  }
  retryUncertain(id, confirmedNotSent) {
    if (confirmedNotSent !== true) throw new Error('delivery_confirmation_required');
    this.prepare(
      "UPDATE deliveries SET state='queued', next_attempt_at=?, last_error=NULL,refresh_job_id=NULL WHERE id=? AND state='uncertain'",
    ).run(isoNow(), Number(id));
    this.prepare(
      "UPDATE offers SET status='ready',last_error=NULL WHERE id=(SELECT offer_id FROM deliveries WHERE id=? AND state='queued')",
    ).run(Number(id));
    this.event('delivery_manual_retry', null, { deliveryId: Number(id) });
  }

  setting(key, fallback = '') {
    return this.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? fallback;
  }

  setSetting(key, value) {
    this.prepare(
      `INSERT INTO settings(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(key, String(value));
  }

  event(kind, offerId, detail = {}) {
    this.prepare('INSERT INTO events(created_at,kind,offer_id,detail) VALUES(?,?,?,?)').run(
      isoNow(),
      kind,
      offerId ?? null,
      JSON.stringify(detail),
    );
  }

  createOffer(input, { env = process.env } = {}) {
    const offer = normalizeOfferInput(input, env);
    const coupon = couponPrice(offer.priceCents, offer.coupon, offer.couponRules);
    const fingerprint = offerFingerprint(
      offer.marketplace,
      offer.productKey,
      offer.variant,
      offer.priceCents,
      coupon.final,
      offer.coupon,
      offer.couponRules,
    );
    const r = this.prepare(
      `INSERT INTO offers(created_at,marketplace,product_key,product_url,affiliate_url,affiliate_validation,title,price_cents,old_price_cents,coupon,note,image_url,fingerprint,variant,final_price_cents,coupon_rules,coupon_condition,page_coupon) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      isoNow(),
      offer.marketplace,
      offer.productKey,
      offer.productUrl,
      offer.affiliateUrl,
      offer.affiliateValidation,
      offer.title,
      offer.priceCents,
      offer.oldPriceCents,
      offer.coupon,
      offer.note,
      offer.imageUrl,
      fingerprint,
      offer.variant,
      coupon.final,
      JSON.stringify(offer.couponRules),
      coupon.condition,
      offer.pageCoupon,
    );
    const id = Number(r.lastInsertRowid);
    this.event('offer_created', id, { validation: offer.affiliateValidation });
    return this.getOffer(id);
  }

  getOffer(id) {
    return this.prepare('SELECT * FROM offers WHERE id=?').get(Number(id));
  }

  listOffers(limit = 50) {
    return this.prepare('SELECT * FROM offers ORDER BY id DESC LIMIT ?').all(
      limit === null ? -1 : Math.min(Number(limit) || 50, 200),
    );
  }

  enqueue(offerId, destination, { mode = 'automatic', scheduledAt = isoNow() } = {}) {
    if (mode !== 'automatic' || !Number.isFinite(Date.parse(scheduledAt)))
      throw new Error('invalid_schedule');
    scheduledAt = new Date(scheduledAt).toISOString();
    if (!destination || typeof destination !== 'string')
      throw new Error('destination_not_configured');
    const offer = this.getOffer(offerId);
    if (!offer) throw new Error('offer_not_found');
    if (
      offer.affiliate_validation === 'domain_only' ||
      offer.affiliate_validation === 'product_id_match'
    )
      throw new Error('affiliate_revalidation_required');
    const rules = JSON.parse(offer.coupon_rules || 'null');
    couponPrice(offer.price_cents, offer.coupon, rules);
    const existing = this.prepare(
      "SELECT * FROM deliveries WHERE offer_id=? AND destination=? AND state IN ('queued','sending','sent','uncertain') ORDER BY id DESC LIMIT 1",
    ).get(Number(offerId), destination);
    if (existing) return existing;

    const r = this.prepare(
      "INSERT INTO deliveries(offer_id,destination,state,attempts,next_attempt_at,scheduled_at,mode) VALUES(?,?,'queued',0,?,?,?)",
    ).run(Number(offerId), destination, scheduledAt, scheduledAt, mode);
    const id = Number(r.lastInsertRowid);
    this.event('delivery_queued', offerId, { destination, deliveryId: id });
    return this.prepare('SELECT * FROM deliveries WHERE id=?').get(id);
  }

  nextDelivery() {
    const at = isoNow();
    return this.prepare(
      `SELECT d.*,o.*,d.id AS delivery_id,d.state AS delivery_state,d.attempts AS delivery_attempts,d.destination AS delivery_destination FROM deliveries d JOIN offers o ON o.id=d.offer_id WHERE d.state='queued' AND d.next_attempt_at<=? AND (d.scheduled_at='' OR d.scheduled_at<=?) ORDER BY d.next_attempt_at,d.id LIMIT 1`,
    ).get(at, at);
  }
  otherPendingProduct(offer, destination = null) {
    return this.prepare(
      "SELECT d.id,d.state FROM deliveries d JOIN offers o ON o.id=d.offer_id WHERE o.product_key=? AND o.variant=? AND o.marketplace=? AND (? IS NULL OR d.destination=?) AND d.state IN ('queued','sending','uncertain') AND (o.id!=? OR d.state='uncertain') LIMIT 1",
    ).get(offer.product_key, offer.variant, offer.marketplace, destination, destination, offer.id);
  }
  blockDelivery(id, reason) {
    const row = this.prepare('SELECT * FROM deliveries WHERE id=?').get(id);
    if (!row) return;
    this.prepare(
      "UPDATE deliveries SET state='cancelled',last_error=? WHERE id=? AND state='queued'",
    ).run(reason, id);
    this.event('delivery_approval_invalidated', row.offer_id, { deliveryId: id, reason });
  }
  saveAttemptMessage(id, message, priceCents = null) {
    this.prepare('UPDATE deliveries SET sent_message=?,sent_price_cents=? WHERE id=?').run(
      message,
      priceCents,
      id,
    );
  }
  setOfferEvidence(id, { verifiedAt = '', stockStatus = 'unknown' }) {
    this.prepare("UPDATE offers SET source='browser',verified_at=?,stock_status=? WHERE id=?").run(
      verifiedAt,
      stockStatus,
      id,
    );
    return this.getOffer(id);
  }
  readForJob(jobId) {
    return this.prepare('SELECT * FROM product_reads WHERE job_id=? ORDER BY id DESC LIMIT 1').get(
      jobId,
    );
  }
  recordRead(r) {
    this.prepare(
      `INSERT INTO product_reads(recorded_at,job_id,kind,topic_id,marketplace,product_key,variant,product_url,title,price_cents,price_condition,stock_status,affiliate_url,offer_id,decision,reason,diagnostics)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      r.recordedAt,
      r.jobId ?? null,
      r.kind,
      r.topicId ?? null,
      r.marketplace,
      r.productKey || '',
      r.variant || '',
      r.productUrl || '',
      String(r.title || '').slice(0, 500),
      r.priceCents ?? null,
      r.priceCondition || '',
      r.stockStatus || '',
      r.affiliateUrl || '',
      r.offerId ?? null,
      r.decision,
      String(r.reason || '').slice(0, 500),
      JSON.stringify(r.diagnostics || {}).slice(0, 4000),
    );
  }
  // Every observation of a product price; history only feeds the "Menor preço" mark and the monitor.
  recordPrice({
    observedAt,
    marketplace,
    productKey,
    variant = '',
    priceCents,
    priceCondition = '',
  }) {
    this.prepare(
      "INSERT INTO price_history(observed_at,marketplace,product_key,variant,price_cents,source,price_condition) VALUES(?,?,?,?,?,'browser',?)",
    ).run(observedAt, marketplace, productKey, variant, priceCents, priceCondition);
  }
  lowestPrice(marketplace, productKey, variant = '') {
    const row = this.prepare(
      'SELECT MIN(price_cents) AS lowest, COUNT(*) AS count FROM price_history WHERE marketplace=? AND product_key=? AND variant=?',
    ).get(marketplace, productKey, variant);
    return { lowest: row.lowest ?? null, count: Number(row.count) };
  }
  // True when the offer's current price (the unconditional one) matches the lowest seen, with
  // at least two observations to compare.
  isLowestPrice(offer) {
    const { lowest, count } = this.lowestPrice(offer.marketplace, offer.product_key, offer.variant);
    return count >= 2 && offer.price_cents <= lowest;
  }
  evidenceFor(offer) {
    if (offer?.source !== 'browser') return undefined;
    return this.prepare(
      "SELECT *,CASE WHEN stock_status='available' THEN 1 ELSE 0 END AS available FROM platform_observations WHERE marketplace=? AND product_key=? AND variant=?",
    ).get(offer.marketplace, offer.product_key, offer.variant);
  }
  approveDelivery(id, offer) {
    this.prepare(
      'UPDATE deliveries SET approved_price_cents=?,approved_message=?,approved_metadata=? WHERE id=?',
    ).run(
      offer.price_cents,
      this.messageFor(offer),
      JSON.stringify({
        productKey: offer.product_key,
        variant: offer.variant,
        url: offer.product_url,
        affiliateUrl: offer.affiliate_url,
        title: offer.title,
        note: offer.note,
        image: offer.image_url,
        priceCondition: this.evidenceFor(offer)?.price_condition || '',
      }),
      id,
    );
  }
  updateCapturePrice(id, capture) {
    const offer = this.getOffer(id);
    const rules = JSON.parse(offer.coupon_rules || 'null');
    const coupon = couponPrice(capture.price_cents, offer.coupon, rules);
    const fingerprint = offerFingerprint(
      offer.marketplace,
      offer.product_key,
      offer.variant,
      capture.price_cents,
      coupon.final,
      offer.coupon,
      rules,
    );
    this.prepare(
      'UPDATE offers SET price_cents=?,final_price_cents=?,fingerprint=?,verified_at=?,stock_status=?,coupon_condition=? WHERE id=?',
    ).run(
      capture.price_cents,
      coupon.final,
      fingerprint,
      capture.observed_at,
      captureStock(capture),
      coupon.condition,
      id,
    );
    return this.getOffer(id);
  }
  deliveryPage({ filter = 'all', destination = null, before = null, limit = 50 } = {}) {
    const states = {
      all: ['queued', 'sending', 'sent', 'failed', 'uncertain', 'cancelled'],
      active: ['queued', 'sending'],
      attention: ['failed', 'uncertain'],
      history: ['sent', 'cancelled'],
    };
    if (
      !Object.hasOwn(states, filter) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (before !== null && (!Number.isSafeInteger(before) || before < 1)) ||
      (destination !== null && typeof destination !== 'string')
    )
      throw new Error('invalid_request');
    const stateSql = states[filter].map(() => '?').join(',');
    const values = [...states[filter], destination, destination];
    const total = this.prepare(
      `SELECT count(*) AS n FROM deliveries d WHERE d.state IN (${stateSql}) AND (? IS NULL OR d.destination=?)`,
    ).get(...values).n;
    const rows = this.prepare(
      `SELECT d.*,o.title,o.product_key,o.price_cents FROM deliveries d JOIN offers o ON o.id=d.offer_id WHERE d.state IN (${stateSql}) AND (? IS NULL OR d.destination=?) AND (? IS NULL OR d.id<?) ORDER BY d.id DESC LIMIT ?`,
    ).all(...values, before, before, limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return { deliveries: rows, pagination: { total, nextCursor: hasMore ? rows.at(-1).id : null } };
  }

  markSending(deliveryId) {
    return (
      this.prepare(
        "UPDATE deliveries SET state='sending', attempts=attempts+1 WHERE id=? AND state='queued'",
      ).run(deliveryId).changes === 1
    );
  }

  markSent(deliveryId, offerId) {
    const now = isoNow();
    this.prepare(
      "UPDATE deliveries SET state='sent', sent_at=?, last_error=NULL,sent_price_cents=COALESCE(sent_price_cents,(SELECT COALESCE(final_price_cents,price_cents) FROM offers WHERE id=deliveries.offer_id)) WHERE id=?",
    ).run(now, deliveryId);
    this.prepare(
      "UPDATE offers SET status='published', published_at=?, last_error=NULL WHERE id=?",
    ).run(now, offerId);
    this.event('delivery_sent', offerId, { deliveryId });
  }

  markRetry(deliveryId, offerId, error, maxAttempts = 3) {
    const row = this.prepare('SELECT attempts FROM deliveries WHERE id=?').get(deliveryId);
    const attempts = row?.attempts ?? maxAttempts;
    if (attempts >= maxAttempts) {
      this.prepare("UPDATE deliveries SET state='failed', last_error=? WHERE id=?").run(
        String(error),
        deliveryId,
      );
      this.prepare("UPDATE offers SET status='failed', last_error=? WHERE id=?").run(
        String(error),
        offerId,
      );
      this.event('delivery_failed', offerId, { deliveryId, error: String(error) });
      return;
    }
    const delays = [15_000, 60_000, 300_000];
    const next = new Date(Date.now() + delays[Math.max(0, attempts - 1)]).toISOString();
    this.prepare(
      "UPDATE deliveries SET state='queued', next_attempt_at=?, last_error=? WHERE id=?",
    ).run(next, String(error), deliveryId);
    this.event('delivery_retry', offerId, { deliveryId, attempts, next });
  }

  listDeliveries() {
    return this.prepare('SELECT * FROM deliveries ORDER BY id DESC LIMIT 200').all();
  }

  queueStats() {
    return this.prepare(
      `
      SELECT
        COALESCE(SUM(CASE WHEN state='queued' THEN 1 ELSE 0 END),0) AS queued,
        COALESCE(SUM(CASE WHEN state='sent' THEN 1 ELSE 0 END),0) AS sent,
        COALESCE(SUM(CASE WHEN state='failed' THEN 1 ELSE 0 END),0) AS failed,
        COALESCE(SUM(CASE WHEN state='uncertain' THEN 1 ELSE 0 END),0) AS uncertain
      FROM deliveries
    `,
    ).get();
  }

  messageFor(offer, { includePrice = false } = {}) {
    let computed;
    try {
      computed = couponPrice(
        offer.price_cents,
        offer.coupon,
        JSON.parse(offer.coupon_rules || 'null'),
      );
    } catch (error) {
      if (error.message !== 'coupon_expired') throw error;
      computed = {
        final: offer.price_cents,
        condition: 'Cupom expirado. O preço com cupom não está disponível.',
      };
    }
    const message = formatOfferMessage({
      ...offer,
      price_condition: this.evidenceFor(offer)?.price_condition || '',
      final_price_cents: computed.final,
      coupon_condition: computed.condition,
    });
    return includePrice ? { message, priceCents: computed.final } : message;
  }
}
