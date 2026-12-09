import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import {
  normalizeOfferInput,
  extractProductKey,
  detectMarketplace,
  marketplaceLabel,
  money,
} from '../domain/messages.mjs';
import { readSource, resolveStoreLink, telegramChannel } from '../infrastructure/offer-sources.mjs';
import { observedPageFields } from '../domain/page-coupon.mjs';
import { repeatAllowed } from '../domain/rules.mjs';
import { AutomaticPublication } from './automatic-publication.mjs';
import { automaticDiscardReason, checkAutomaticDelivery } from '../domain/automatic.mjs';
import { NICHES, NICHES_BY_ID, classifyNiches } from '../domain/niches.mjs';
import { scoreOffer } from '../domain/offer-score.mjs';
import { offerPriceCents } from '../domain/group-filter.mjs';
import { shopeeShortLink, SHOPEE_TEST_PRODUCT_URL } from '../infrastructure/shopee-affiliate.mjs';

const LEASE_EXPIRED = 'Tempo de leitura esgotado; a leitura será repetida.';
const VALIDATE_EXPIRED =
  'O navegador não concluiu o teste em 3 minutos. Deixe a aba da loja aberta e teste de novo.';
// What happens after a read expires, per kind. Only refresh (by preflight) and a pasted link
// (re-queued once) are read again; the message must not promise more than that.
const EXPIRED = {
  refresh: LEASE_EXPIRED,
  link: 'Tempo de leitura esgotado; o link volta para a fila uma vez.',
  linkFinal: 'Tempo de leitura esgotado duas vezes; adicione o link de novo.',
  product: 'Tempo de leitura esgotado; o produto será lido de novo se voltar na próxima busca.',
  search: 'Tempo de leitura esgotado; a busca roda de novo no próximo ciclo.',
  validate: VALIDATE_EXPIRED,
};
const MAX_CONSECUTIVE_EXPIRIES = 3;
// Errors that mean the store account itself needs the user (login, captcha, block).
const ACCOUNT_CODES = new Set([
  'store_verification_required',
  'store_login_required',
  'source_browser_login_required',
  'source_browser_challenge',
  'source_browser_login_attempt_limit',
  'source_browser_access_denied',
]);
// Failures that concern a single product and must not suspend the store connection.
const PRODUCT_CODES = new Set([
  'source_browser_price_ambiguous',
  'source_browser_identity_unknown',
  'stock_confirmation_required',
  'invalid_price',
  'product_marketplace_mismatch',
]);
// A page that did not open or render in time: the read is lost, not the account.
const TRANSIENT_CODES = new Set(['page_timeout', 'product_read_failed', 'shopee_api_failed']);
const SHOPEE_API_FAILED = 'A API da Shopee recusou o pedido; o próximo job usa o gerador da página';
const SHOPEE_API_FAILURE_WINDOW_MS = 3600000;
// Affiliate generator failures: one is a product problem, several in a row mean the account.
const AFFILIATE_CODES = new Set(['affiliate_tool_missing', 'affiliate_link_timeout']);
const AFFILIATE_STREAK_LIMIT = 3;
// Refresh failures preflight reads again (up to REFRESH_FAILURE_LIMIT in a row).
const RETRY_CODES = new Set([...TRANSIENT_CODES, ...AFFILIATE_CODES]);
const REFRESH_FAILURE_LIMIT = 3;
const DEFAULT_PROBE_KEYWORD = 'fone de ouvido bluetooth';
// Points taken off the store's discount filter so a listing whose page coupon lifts it to a
// group's minimum still comes back from the search.
const SEARCH_COUPON_MARGIN = 15;
// A Mercado Livre catalog link (/p/MLB…) without wid names a product, not a listing: the
// extension reads the listing the page sells and returns the same catalog link with its wid.
function catalogListingOf(marketplace, requested, observed) {
  if (marketplace !== 'mercadolivre') return null;
  try {
    const a = new URL(requested),
      b = new URL(observed);
    const catalog = (u) => u.pathname.match(/\/p\/(MLB\d+)/i)?.[1]?.toUpperCase();
    const wid = (u) => u.searchParams.get('wid') || new URLSearchParams(u.hash.slice(1)).get('wid');
    if (!catalog(a) || wid(a) || catalog(a) !== catalog(b)) return null;
    return /^MLB\d+$/i.test(wid(b) || '') ? wid(b).toUpperCase() : null;
  } catch {
    return null;
  }
}
const cleanSteps = (steps) =>
  Array.isArray(steps)
    ? steps.slice(0, 12).map((step) => ({
        name: String(step?.name || '').slice(0, 40),
        ok: step?.ok === true,
        ms: Number.isFinite(step?.ms) ? Math.max(0, Math.round(step.ms)) : 0,
        ...(step?.detail ? { detail: String(step.detail).slice(0, 200) } : {}),
        ...(step?.code ? { code: String(step.code).slice(0, 60) } : {}),
      }))
    : [];
export const STORES = { mercadolivre: 'Mercado Livre', amazon: 'Amazon', shopee: 'Shopee' };
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const parse = (v) => JSON.parse(v || '[]');
const requireValue = (condition, message = 'invalid_request') => {
  if (!condition) throw new Error(message);
};

export class Platform {
  constructor({ store, policy, now = Date.now, publisherReady = () => false }) {
    Object.assign(this, { store, policy, now });
    this.timer = null;
    this.readingSources = false;
    this.automation = new AutomaticPublication({
      store,
      policy,
      platform: this,
      now,
      publisherReady,
    });
  }
  groups() {
    return this.store
      .prepare('SELECT * FROM destination_groups ORDER BY name')
      .all()
      .map((r) => ({ ...r, niches: parse(r.niches), stores: parse(r.stores) }));
  }
  topics() {
    return this.store
      .prepare('SELECT * FROM topics ORDER BY id')
      .all()
      .map((r) => ({
        ...r,
        stores: parse(r.stores),
        groupIds: parse(r.group_ids),
        keywords: parse(r.keywords),
      }));
  }
  // Stores a topic's extra terms are searched in: the stores of its enabled groups.
  topicStores(topic, groups = this.groups()) {
    const stores = new Set();
    for (const g of groups)
      if (g.enabled && topic.groupIds.includes(g.id)) for (const s of g.stores) stores.add(s);
    return stores;
  }
  // Every search the panel's rules ask for: the terms of each enabled group's niches in the
  // group's stores, plus each enabled topic's extra terms in its groups' stores. A term asked
  // twice for one store is searched once.
  //
  // The store may filter its results by discount (minDiscount). Found offers go to every group
  // the title fits, not only to the groups that asked for the term, and a page coupon can raise
  // the discount past what the store filters on. So the filter is the smallest minimum of all
  // enabled groups in that store, less a margin for coupons.
  searchPlan() {
    const groups = this.groups().filter((g) => g.enabled);
    const storeFloor = new Map();
    for (const g of groups)
      for (const marketplace of g.stores)
        storeFloor.set(
          marketplace,
          Math.min(storeFloor.get(marketplace) ?? Infinity, g.min_discount),
        );
    const minDiscount = (marketplace) =>
      Math.max(0, (storeFloor.get(marketplace) ?? 0) - SEARCH_COUPON_MARGIN);
    const searches = new Map();
    const add = (marketplace, keyword, niche, topicId) => {
      const key = `${marketplace}|${keyword.toLowerCase()}`;
      if (!searches.has(key))
        searches.set(key, {
          marketplace,
          keyword,
          niche,
          topicId,
          minDiscount: minDiscount(marketplace),
        });
    };
    for (const g of groups)
      for (const id of g.niches)
        for (const keyword of NICHES_BY_ID.get(id)?.search || [])
          for (const marketplace of g.stores) add(marketplace, keyword, id, null);
    for (const topic of this.topics().filter((t) => t.enabled))
      for (const marketplace of this.topicStores(topic, groups))
        for (const keyword of topic.keywords) add(marketplace, keyword, null, topic.id);
    return [...searches.values()];
  }
  // Stores that have something to search, ready or not.
  searchStores() {
    const groups = this.groups().filter((g) => g.enabled);
    const stores = new Set();
    for (const g of groups) if (g.niches.length) for (const s of g.stores) stores.add(s);
    for (const t of this.topics().filter((t) => t.enabled))
      for (const s of this.topicStores(t, groups)) stores.add(s);
    return stores;
  }
  saveGroup(input, knownGroups) {
    const known = knownGroups.find((g) => g.id === input.id);
    requireValue(known && /^\d+(?:-\d+)?@g\.us$/.test(input.id), 'invalid_whatsapp_group');
    const { startMinute = 480, endMinute = 1320, intervalMinutes = 60, enabled = true } = input;
    requireValue([startMinute, endMinute].every((v) => Number.isInteger(v) && v >= 0 && v < 1440));
    requireValue(
      Number.isInteger(intervalMinutes) && intervalMinutes > 0 && intervalMinutes <= 1440,
    );
    requireValue(typeof enabled === 'boolean');
    const previous = this.groups().find((g) => g.id === input.id);
    // Filters not sent keep what the group already had.
    const pick = (key, column, fallback) =>
      input[key] !== undefined ? input[key] : previous ? previous[column] : fallback;
    const niches = pick('niches', 'niches', []);
    const stores = pick('stores', 'stores', Object.keys(STORES));
    const minCents = pick('minCents', 'min_cents', 0);
    const maxCents = pick('maxCents', 'max_cents', null);
    const minDiscount = pick('minDiscount', 'min_discount', 20);
    const minScore = pick('minScore', 'min_score', 0);
    requireValue(Array.isArray(niches) && niches.every((n) => NICHES_BY_ID.has(n)));
    requireValue(
      Array.isArray(stores) && stores.length > 0 && stores.every((s) => Object.hasOwn(STORES, s)),
    );
    requireValue(
      Number.isSafeInteger(minCents) &&
        minCents >= 0 &&
        (maxCents === null || (Number.isSafeInteger(maxCents) && maxCents >= minCents)),
    );
    requireValue(Number.isInteger(minDiscount) && minDiscount >= 0 && minDiscount <= 100);
    requireValue(Number.isInteger(minScore) && minScore >= 0 && minScore <= 100);
    const changed =
      previous &&
      (previous.enabled !== +enabled ||
        previous.start_minute !== startMinute ||
        previous.end_minute !== endMinute ||
        previous.interval_minutes !== intervalMinutes ||
        JSON.stringify(previous.niches) !== JSON.stringify(niches) ||
        JSON.stringify(previous.stores) !== JSON.stringify(stores) ||
        previous.min_cents !== minCents ||
        previous.max_cents !== maxCents ||
        previous.min_discount !== minDiscount ||
        previous.min_score !== minScore);
    this.store
      .prepare(
        `INSERT INTO destination_groups(id,name,enabled,start_minute,end_minute,interval_minutes,niches,stores,min_cents,max_cents,min_discount,min_score)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,enabled=excluded.enabled,
      start_minute=excluded.start_minute,end_minute=excluded.end_minute,interval_minutes=excluded.interval_minutes,
      niches=excluded.niches,stores=excluded.stores,min_cents=excluded.min_cents,max_cents=excluded.max_cents,
      min_discount=excluded.min_discount,min_score=excluded.min_score,
      revision=destination_groups.revision+?`,
      )
      .run(
        input.id,
        known.name,
        +enabled,
        startMinute,
        endMinute,
        intervalMinutes,
        JSON.stringify(niches),
        JSON.stringify(stores),
        minCents,
        maxCents,
        minDiscount,
        minScore,
        changed ? 1 : 0,
      );
    if (changed)
      for (const delivery of this.store
        .prepare("SELECT id FROM deliveries WHERE destination=? AND state='queued'")
        .all(input.id))
        this.store.blockDelivery(delivery.id, 'Regras do grupo alteradas; o envio será reavaliado');
    return this.groups();
  }
  saveTopic(input) {
    const { name, keywords, groupIds, enabled = true } = input;
    requireValue(typeof name === 'string' && name.trim().length > 0 && name.length <= 100);
    requireValue(
      Array.isArray(keywords) &&
        keywords.length > 0 &&
        keywords.length <= 20 &&
        keywords.every((s) => typeof s === 'string' && s.trim() && s.length <= 100),
    );
    const groups = new Set(this.groups().map((g) => g.id));
    requireValue(
      Array.isArray(groupIds) && groupIds.length > 0 && groupIds.every((id) => groups.has(id)),
    );
    requireValue(typeof enabled === 'boolean');
    const values = [
      name.trim(),
      JSON.stringify(keywords.map((s) => s.trim())),
      JSON.stringify(groupIds),
      +enabled,
    ];
    if (input.id) {
      requireValue(
        Number.isSafeInteger(input.id) &&
          this.store.prepare('SELECT 1 FROM topics WHERE id=?').get(input.id),
      );
      this.store
        .prepare('UPDATE topics SET name=?,keywords=?,group_ids=?,enabled=? WHERE id=?')
        .run(...values, input.id);
      this.store
        .prepare(
          "UPDATE browser_jobs SET state='cancelled',error='Tema atualizado' WHERE topic_id=? AND kind IN ('search','product') AND state IN ('pending','running')",
        )
        .run(input.id);
    } else
      this.store
        .prepare(
          'INSERT INTO topics(name,keywords,min_cents,max_cents,stores,group_ids,enabled) VALUES(?,?,0,NULL,?,?,?)',
        )
        .run(values[0], values[1], JSON.stringify(Object.keys(STORES)), values[2], values[3]);
    return this.topics();
  }
  pair(extensionId) {
    requireValue(/^[a-p]{32}$/.test(extensionId));
    const token = randomBytes(32).toString('hex');
    this.store.setSetting('bridge_extension_id', extensionId);
    this.store.setSetting('bridge_token', token);
    return { token };
  }
  authenticate(token) {
    const expected = this.store.setting('bridge_token');
    if (
      !/^[a-f0-9]{64}$/.test(expected) ||
      typeof token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(token)
    )
      return false;
    return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  }
  bridgeConnected() {
    const last = Number(this.store.setting('bridge_last_seen', '0'));
    const now = this.now();
    return last > 0 && now >= last && now - last < 90000;
  }
  status() {
    const topics = this.topics();
    const connections = this.store.prepare('SELECT * FROM store_connections').all();
    const activeStores = this.searchStores();
    const blocked = connections.filter(
      (c) => activeStores.has(c.marketplace) && c.state !== 'ready',
    );
    const ready = connections.some((c) => activeStores.has(c.marketplace) && c.state === 'ready');
    const searchBlockedReason = !activeStores.size
      ? 'Escolha nichos em um grupo ativo ou cadastre termos extras para pesquisar.'
      : !ready
        ? blocked
            .map((c) => `${STORES[c.marketplace]}: ${c.last_error || 'valide a conexão da loja'}`)
            .join(' · ')
        : '';
    return {
      operationActive: this.store.operationActive(),
      groups: this.groups(),
      topics,
      niches: NICHES.map(({ id, label }) => ({ id, label })),
      connections,
      searchBlockedReason,
      lastSearchError:
        this.store
          .prepare(
            "SELECT state,error FROM browser_jobs WHERE kind='search' AND state IN ('done','failed') ORDER BY id DESC LIMIT 1",
          )
          .get()?.error || '',
      bridgeConnected: this.bridgeConnected(),
      diagnostics: Object.fromEntries(Object.keys(STORES).map((m) => [m, this.diagnostic(m)])),
      nextSearchAt: this.store.setting('next_search_at'),
      lastSearchAt: this.store.setting('last_search_at'),
      pendingJobs: this.store
        .prepare("SELECT count(*) AS n FROM browser_jobs WHERE state IN ('pending','running')")
        .get().n,
    };
  }
  recordRead(job, fields) {
    let productKey = '',
      productUrl = '';
    try {
      productUrl = JSON.parse(job.payload).productUrl || '';
      productKey = productUrl ? extractProductKey(job.marketplace, productUrl) || '' : '';
    } catch {
      // Unreadable payload: the read is recorded without product key.
    }
    this.store.recordRead({
      recordedAt: new Date(this.now()).toISOString(),
      jobId: job.id,
      kind: job.kind,
      topicId: job.topic_id,
      marketplace: job.marketplace,
      productKey,
      productUrl,
      ...fields,
    });
  }
  connectionReady(marketplace) {
    return (
      this.store.prepare('SELECT state FROM store_connections WHERE marketplace=?').get(marketplace)
        ?.state === 'ready'
    );
  }
  // A pasted link becomes the same product read a topic search would create; the topic's
  // keywords, stores, price range and groups decide whether it is sent.
  addLink({ productUrl, topicId }) {
    requireValue(typeof productUrl === 'string' && productUrl.length <= 2048, 'invalid_url');
    const topic = this.topics().find((t) => t.id === topicId);
    requireValue(topic?.enabled, 'link_topic_required');
    const marketplace = detectMarketplace(productUrl);
    requireValue(marketplace && extractProductKey(marketplace, productUrl), 'invalid_url');
    // claimJob only hands out reads of a validated store; a link for any other store would
    // wait forever.
    requireValue(this.connectionReady(marketplace), 'link_store_not_ready');
    const id = this.addJob(marketplace, 'product', { productUrl, link: true }, { topicId });
    this.store.event('link_added', null, { jobId: id, topicId, marketplace });
    return id;
  }
  links(limit = 20) {
    const context = this.statusContext();
    const topics = context.topics;
    const operationActive = this.store.operationActive();
    return this.store
      .prepare(
        "SELECT * FROM browser_jobs WHERE kind='product' AND json_extract(payload,'$.link')=1 ORDER BY id DESC LIMIT ?",
      )
      .all(limit)
      .map((job) => {
        const payload = JSON.parse(job.payload);
        const { productUrl } = payload;
        const topic = topics.find((t) => t.id === job.topic_id);
        return {
          id: job.id,
          productUrl,
          marketplace: job.marketplace,
          topic: topic?.name || '',
          createdAt: job.created_at,
          ...this.linkStatus({ ...job, payload }, context, operationActive),
        };
      });
  }
  linkStatus(job, context, operationActive) {
    if (job.state === 'pending')
      return {
        state: 'waiting',
        detail: operationActive
          ? 'Aguardando leitura no navegador'
          : 'Operação pausada; a leitura começa ao iniciar',
      };
    if (job.state === 'running')
      return { state: 'waiting', detail: 'Lendo o produto no navegador' };
    if (job.state !== 'done')
      return { state: 'blocked', detail: job.error || 'Leitura não concluída' };
    const productKey = extractProductKey(job.marketplace, job.payload.productUrl);
    const offer = this.store
      .prepare(
        "SELECT * FROM offers WHERE marketplace=? AND product_key=? AND source='browser' AND discarded_at IS NULL ORDER BY id DESC LIMIT 1",
      )
      .get(job.marketplace, productKey);
    if (!offer)
      return {
        state: 'blocked',
        detail: this.store.readForJob(job.id)?.reason || 'Produto não virou oferta',
      };
    return { ...this.offerStatus(offer, context), title: offer.title };
  }
  // Current send outcome of an offer, with the reason it was or was not sent.
  // Groups and topics change rarely; a list of reads loads them once and passes them along.
  statusContext() {
    return { groups: this.groups(), topics: this.topics() };
  }
  offerStatus(offer, { groups: allGroups }) {
    const groupName = (id) => allGroups.find((g) => g.id === id)?.name || id;
    const deliveries = this.store
      .prepare('SELECT * FROM deliveries WHERE offer_id=? ORDER BY id DESC')
      .all(offer.id);
    const sent = deliveries.filter((d) => d.state === 'sent');
    if (sent.length)
      return {
        state: 'sent',
        detail: `Enviado para ${sent.map((d) => groupName(d.destination)).join(', ')}`,
        sentAt: sent[0].sent_at,
      };
    const active = deliveries.find((d) => ['queued', 'sending'].includes(d.state));
    if (active)
      return {
        state: 'queued',
        detail: `Na fila para ${groupName(active.destination)}${active.last_error ? ` · ${active.last_error}` : ''}`,
      };
    if (deliveries.some((d) => d.state === 'uncertain'))
      return { state: 'blocked', detail: 'Resultado incerto; confira em Envios' };
    const groups = allGroups.filter((g) => g.enabled);
    const rejection = this.groupRejections(offer, groups);
    const matching = groups.filter((g) => !automaticDiscardReason(g, offer)).map((g) => g.id);
    if (!matching.length)
      return {
        state: 'blocked',
        detail: groups.length ? rejection : 'Nenhum grupo habilitado para envios',
      };
    const reasons = matching.map((id) => this.policy.ready(offer, id));
    if (reasons.every((r) => !r.allowed)) return { state: 'blocked', detail: reasons[0].reason };
    const cancelled = deliveries.find((d) => d.state === 'cancelled' && d.last_error);
    return {
      state: 'waiting',
      detail: `Aguardando a vez no grupo (horário, intervalo e uma oferta por vez)${cancelled ? ` · último cancelamento: ${cancelled.last_error}` : ''}`,
    };
  }
  audit({ filter = 'all', before = null, limit = 50 } = {}) {
    const filters = {
      all: "decision!='search'",
      offer: "decision='offer'",
      sent: "decision='offer' AND EXISTS (SELECT 1 FROM deliveries d WHERE d.offer_id=r.offer_id AND d.state='sent')",
      discarded: "decision='discarded'",
      failed: "decision='failed'",
      search: "decision='search'",
      refresh: "decision IN ('refresh','validate')",
    };
    requireValue(
      Object.hasOwn(filters, filter) &&
        Number.isSafeInteger(limit) &&
        limit > 0 &&
        limit <= 20000 &&
        (before === null || (Number.isSafeInteger(before) && before > 0)),
    );
    const context = this.statusContext();
    const topics = new Map(context.topics.map((t) => [t.id, t]));
    const rows = this.store
      .prepare(
        `SELECT r.* FROM product_reads r WHERE ${filters[filter]} AND (? IS NULL OR r.id<?) ORDER BY r.id DESC LIMIT ?`,
      )
      .all(before, before, limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const counts = Object.fromEntries(
      this.store
        .prepare('SELECT decision,count(*) AS n FROM product_reads GROUP BY decision')
        .all()
        .map((c) => [c.decision, c.n]),
    );
    return {
      reads: rows.map((r) => {
        const offer = r.offer_id && this.store.getOffer(r.offer_id);
        const outcome =
          r.decision === 'offer' && offer
            ? this.offerStatus(offer, context)
            : { state: r.decision === 'failed' ? 'failed' : 'none', detail: '' };
        return {
          id: r.id,
          recordedAt: r.recorded_at,
          kind: r.kind,
          marketplace: r.marketplace,
          topic: topics.get(r.topic_id)?.name || '',
          productKey: r.product_key,
          variant: r.variant,
          productUrl: r.product_url,
          title: r.title || offer?.title || '',
          priceCents: r.price_cents,
          priceCondition: r.price_condition,
          stockStatus: r.stock_status,
          affiliateUrl: r.affiliate_url || offer?.affiliate_url || '',
          offerId: r.offer_id,
          decision: r.decision,
          reason: r.reason,
          outcome,
          diagnostics: JSON.parse(r.diagnostics || '{}'),
        };
      }),
      counts,
      pagination: { nextCursor: hasMore ? rows.at(-1).id : null },
    };
  }
  // Whole audit as CSV, in pages of reads so the caller can yield between them; nothing is
  // cut off however long the history is.
  *auditCsvChunks(pageSize = 500) {
    const head = [
      'lido_em',
      'tipo',
      'loja',
      'tema',
      'produto',
      'codigo',
      'variante',
      'url',
      'preco',
      'condicao',
      'estoque',
      'link_afiliado',
      'decisao',
      'motivo',
      'situacao_envio',
      'detalhe_envio',
      'enviado_em',
      'diagnostico',
    ];
    const cell = (v) => {
      let text = String(v ?? '');
      // Titles and reasons come from store pages: a leading = + - @ (or tab/CR) would make
      // Excel run the cell as a formula. The apostrophe keeps it as text.
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
      return /[";\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    const line = (r) =>
      [
        r.recordedAt,
        r.kind,
        marketplaceLabel(r.marketplace),
        r.topic,
        r.title,
        r.productKey,
        r.variant,
        r.productUrl,
        r.priceCents == null ? '' : (r.priceCents / 100).toFixed(2).replace('.', ','),
        r.priceCondition,
        r.stockStatus,
        r.affiliateUrl,
        r.decision,
        r.reason,
        r.outcome.state,
        r.outcome.detail,
        r.outcome.sentAt || '',
        JSON.stringify(r.diagnostics),
      ]
        .map(cell)
        .join(';');
    // BOM + semicolons so Excel in pt-BR opens it with accents and columns intact.
    yield '\ufeff' + head.join(';') + '\r\n';
    let before = null;
    do {
      const page = this.audit({ filter: 'all', before, limit: pageSize });
      if (page.reads.length) yield page.reads.map(line).join('\r\n') + '\r\n';
      before = page.pagination.nextCursor;
    } while (before !== null);
  }
  addJob(marketplace, kind, payload, { topicId = null, deliveryId = null } = {}) {
    requireValue(Object.hasOwn(STORES, marketplace));
    requireValue(
      ['search', 'product', 'refresh', 'validate'].includes(kind) &&
        payload &&
        typeof payload === 'object',
    );
    if (kind === 'search')
      requireValue(
        typeof payload.keyword === 'string' &&
          payload.keyword.trim() &&
          payload.keyword.length <= 100,
      );
    else
      requireValue(
        detectMarketplace(payload.productUrl) === marketplace &&
          extractProductKey(marketplace, payload.productUrl),
        'invalid_url',
      );
    // With the official API configured, the extension only reads the page; the link comes from the API.
    if (marketplace === 'shopee' && ['product', 'refresh'].includes(kind) && this.shopeeApiUsable())
      payload = { ...payload, apiLink: true };
    const r = this.store
      .prepare(
        'INSERT INTO browser_jobs(marketplace,kind,payload,created_at,topic_id,delivery_id) VALUES(?,?,?,?,?,?)',
      )
      .run(
        marketplace,
        kind,
        JSON.stringify(payload),
        new Date(this.now()).toISOString(),
        topicId,
        deliveryId,
      );
    return Number(r.lastInsertRowid);
  }
  validateConnection(marketplace, productUrl) {
    requireValue(
      detectMarketplace(productUrl) === marketplace && extractProductKey(marketplace, productUrl),
      'invalid_url',
    );
    this.expireJobs();
    const existing = this.store
      .prepare(
        "SELECT id FROM browser_jobs WHERE marketplace=? AND kind='validate' AND state IN ('pending','running')",
      )
      .get(marketplace);
    if (existing) return existing.id;
    this.store
      .prepare("UPDATE store_connections SET state='validating',last_error='' WHERE marketplace=?")
      .run(marketplace);
    return this.addJob(marketplace, 'validate', { productUrl });
  }
  // "Testar agora": a search and the first product found, end to end, with each step recorded.
  startDiagnostic(marketplace) {
    requireValue(Object.hasOwn(STORES, marketplace));
    this.expireJobs();
    if (this.diagnostic(marketplace).state === 'running') return this.diagnostic(marketplace);
    const keyword =
      this.topics().find((t) => t.enabled && this.topicStores(t).has(marketplace))?.keywords[0] ||
      NICHES_BY_ID.get(
        this.groups().find((g) => g.enabled && g.niches.length && g.stores.includes(marketplace))
          ?.niches[0],
      )?.search[0] ||
      DEFAULT_PROBE_KEYWORD;
    const id = this.addJob(marketplace, 'search', { keyword, diagnostic: true });
    this.store.setSetting(`diagnostic_job_${marketplace}`, String(id));
    return this.diagnostic(marketplace);
  }
  diagnostic(marketplace) {
    const id = Number(this.store.setting(`diagnostic_job_${marketplace}`, '0'));
    const search = id && this.store.prepare('SELECT * FROM browser_jobs WHERE id=?').get(id);
    if (!search) return { state: 'idle', steps: [], error: '', startedAt: '' };
    const product = this.store
      .prepare(
        "SELECT * FROM browser_jobs WHERE kind='validate' AND json_extract(payload,'$.diagnosticOf')=? ORDER BY id DESC LIMIT 1",
      )
      .get(id);
    const steps = [search, product]
      .filter(Boolean)
      .flatMap((job) => JSON.parse(job.result || '{}').steps || []);
    const last = product || search;
    const state = ['pending', 'running'].includes(last.state)
      ? 'running'
      : last.state === 'done' && product
        ? 'ok'
        : 'failed';
    const error =
      state !== 'failed'
        ? ''
        : last.error ||
          (last.state === 'done'
            ? 'A busca não encontrou produtos desta loja.'
            : 'Teste cancelado.');
    return { state, steps, error, startedAt: search.created_at };
  }
  claimJob() {
    this.store.setSetting('bridge_last_seen', String(this.now()));
    this.expireJobs();
    const job = this.store
      .prepare(
        "SELECT j.* FROM browser_jobs j JOIN store_connections c ON c.marketplace=j.marketplace WHERE j.state='pending' AND (j.kind='validate' OR json_extract(j.payload,'$.diagnostic')=1 OR (? AND c.state='ready')) ORDER BY CASE j.kind WHEN 'refresh' THEN 0 WHEN 'validate' THEN 1 ELSE 2 END,j.id LIMIT 1",
      )
      .get(this.store.operationActive() ? 1 : 0);
    if (!job) return null;
    // A job queued while the API was usable must not depend on it once it is not (failure, removal).
    let payload = JSON.parse(job.payload);
    if (payload.apiLink === true && !this.shopeeApiUsable()) {
      delete payload.apiLink;
      this.store
        .prepare('UPDATE browser_jobs SET payload=? WHERE id=?')
        .run(JSON.stringify(payload), job.id);
    }
    const claimed = this.store
      .prepare(
        "UPDATE browser_jobs SET state='running',leased_until=? WHERE id=? AND state='pending'",
      )
      .run(new Date(this.now() + 180000).toISOString(), job.id);
    if (claimed.changes !== 1) return null;
    return { ...job, payload };
  }
  suspendStore(marketplace, reason) {
    this.store
      .prepare("UPDATE store_connections SET state='attention',last_error=? WHERE marketplace=?")
      .run(reason, marketplace);
    this.store
      .prepare(
        "UPDATE browser_jobs SET state='cancelled',error='Conexão suspensa' WHERE marketplace=? AND state IN ('pending','running') AND kind IN ('search','product')",
      )
      .run(marketplace);
  }
  expireJobs() {
    const now = new Date(this.now()).toISOString();
    const expired = this.store
      .prepare("SELECT * FROM browser_jobs WHERE state='running' AND leased_until<?")
      .all(now);
    for (const job of expired) {
      const payload = JSON.parse(job.payload);
      const link = job.kind === 'product' && payload.link === true;
      const requeue = link && !payload.retried;
      const reason = requeue ? EXPIRED.link : link ? EXPIRED.linkFinal : EXPIRED[job.kind];
      if (requeue)
        this.store
          .prepare(
            "UPDATE browser_jobs SET state='pending',leased_until=NULL,payload=? WHERE id=? AND state='running'",
          )
          .run(JSON.stringify({ ...payload, retried: true }), job.id);
      else
        this.store
          .prepare("UPDATE browser_jobs SET state='failed',error=? WHERE id=? AND state='running'")
          .run(reason, job.id);
      this.recordRead(job, { decision: 'failed', reason });
    }
    // A connection left "validating" without a live test (expired just now, or before an
    // update) must end with a visible answer instead of keeping the button locked.
    this.store
      .prepare(
        "UPDATE store_connections SET state='attention',last_error=? WHERE state='validating' AND NOT EXISTS (SELECT 1 FROM browser_jobs j WHERE j.marketplace=store_connections.marketplace AND j.kind='validate' AND (j.state='pending' OR (j.state='running' AND j.leased_until>=?)))",
      )
      .run(VALIDATE_EXPIRED, now);
    // One expired read is usually a closed tab or a sleeping computer, not a blocked account.
    // Suspend the store only after several consecutive expirations without any result.
    for (const { marketplace, kind } of expired) {
      if (kind === 'validate') continue;
      const key = `lease_expiries_${marketplace}`;
      const count = Number(this.store.setting(key, '0')) + 1;
      if (count >= MAX_CONSECUTIVE_EXPIRIES) {
        this.store.setSetting(key, '0');
        this.suspendStore(
          marketplace,
          'A leitura expirou várias vezes. Valide a conexão novamente.',
        );
      } else this.store.setSetting(key, String(count));
    }
  }
  completeJob(id, result) {
    requireValue(Number.isSafeInteger(id) && id > 0);
    const job = this.store.prepare('SELECT * FROM browser_jobs WHERE id=?').get(id);
    requireValue(job, 'invalid_request');
    requireValue(result && typeof result === 'object');
    const receiptHash = hash(result);
    if (job.state === 'cancelled') return;
    // The lease expired and the read was already given up: drop the late result quietly.
    if (job.state === 'failed' && job.result == null) return;
    if (['done', 'failed'].includes(job.state)) {
      requireValue(JSON.parse(job.result || '{}').receiptHash === receiptHash);
      return;
    }
    requireValue(job.state === 'running' && Date.parse(job.leased_until) >= this.now());
    this.store.setSetting(`lease_expiries_${job.marketplace}`, '0');
    if (result.error) {
      this.failJob(job, result, receiptHash);
      return;
    }
    this.finishJob(job, result, receiptHash);
  }
  // Shopee: the page is read by the extension, the affiliate link comes from the official API.
  async completeJobWithApi(id, result, { fetchImpl = globalThis.fetch } = {}) {
    requireValue(Number.isSafeInteger(id) && id > 0);
    const job = this.store.prepare('SELECT * FROM browser_jobs WHERE id=?').get(id);
    requireValue(job, 'invalid_request');
    requireValue(result && typeof result === 'object');
    const payload = JSON.parse(job.payload);
    const o = result.observation;
    if (
      job.state !== 'running' ||
      payload.apiLink !== true ||
      result.error ||
      !o ||
      typeof o !== 'object' ||
      o.affiliateUrl
    )
      return this.completeJob(id, result);
    if (!this.shopeeApiUsable()) {
      // The API went down (or was removed) while this read ran: read the product again with the page generator.
      this.completeJob(id, { error: SHOPEE_API_FAILED, code: 'shopee_api_failed' });
      if (job.kind === 'product') {
        const { apiLink, ...rest } = payload;
        this.addJob(job.marketplace, 'product', rest, { topicId: job.topic_id });
      }
      return;
    }
    const { appId, secret } = this.shopeeApiCredentials();
    let link = '';
    try {
      link = await shopeeShortLink({
        appId,
        secret,
        originUrl: payload.productUrl,
        fetchImpl,
        now: this.now,
      });
    } catch {
      this.store.setSetting('shopee_api_failed_at', String(this.now()));
      return this.completeJob(id, { error: SHOPEE_API_FAILED, code: 'shopee_api_failed' });
    }
    return this.completeJob(id, {
      ...result,
      observation: { ...o, affiliateUrl: link, affiliateObserved: true },
    });
  }
  shopeeApiCredentials() {
    return {
      appId: this.store.setting('shopee_api_app_id', ''),
      secret: this.store.setting('shopee_api_secret', ''),
    };
  }
  shopeeApiConfigured() {
    const { appId, secret } = this.shopeeApiCredentials();
    return Boolean(appId && secret);
  }
  // Configured, and the API did not fail in the last hour.
  shopeeApiUsable() {
    if (!this.shopeeApiConfigured()) return false;
    const failedAt = Number(this.store.setting('shopee_api_failed_at', '0'));
    return !(failedAt && this.now() - failedAt < SHOPEE_API_FAILURE_WINDOW_MS);
  }
  // What the panel may see: never the secret.
  shopeeApiStatus() {
    return {
      configured: this.shopeeApiConfigured(),
      appId: this.shopeeApiCredentials().appId,
    };
  }
  // An empty secret keeps the saved one; remove clears both.
  saveShopeeApi({ appId, secret, remove } = {}) {
    if (remove === true) {
      this.store.setSetting('shopee_api_app_id', '');
      this.store.setSetting('shopee_api_secret', '');
    } else {
      requireValue(
        typeof appId === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(appId.trim()) &&
          (secret === undefined || secret === null || typeof secret === 'string') &&
          (secret ?? '').length <= 200,
      );
      this.store.setSetting('shopee_api_app_id', appId.trim());
      if (secret && secret.trim()) this.store.setSetting('shopee_api_secret', secret.trim());
    }
    this.store.setSetting('shopee_api_failed_at', '0');
    return this.shopeeApiStatus();
  }
  async testShopeeApi({ fetchImpl = globalThis.fetch } = {}) {
    const { appId, secret } = this.shopeeApiCredentials();
    requireValue(appId && secret, 'invalid_request');
    return shopeeShortLink({
      appId,
      secret,
      originUrl: SHOPEE_TEST_PRODUCT_URL,
      fetchImpl,
      now: this.now,
    });
  }
  // Records a failed read and decides its reach: the product, or the whole store account.
  failJob(job, result, receiptHash) {
    const reason = String(result.error).slice(0, 300);
    const code = typeof result.code === 'string' ? result.code.slice(0, 100) : '';
    const steps = cleanSteps(result.steps);
    this.store
      .prepare("UPDATE browser_jobs SET state='failed',error=?,result=? WHERE id=?")
      .run(reason, JSON.stringify({ receiptHash, code, steps }), job.id);
    this.recordRead(job, {
      decision: 'failed',
      reason,
      diagnostics: { ...(code ? { code } : {}), ...(steps.length ? { steps } : {}) },
    });
    if (job.kind === 'search' && code === 'search_read_failed') return;
    // "Testar agora" reads its product like the operation does; only a test with a link the
    // user gave decides the store on any failure.
    const userTest = job.kind === 'validate' && JSON.parse(job.payload).diagnostic !== true;
    const productJob = !userTest && ['product', 'refresh', 'validate'].includes(job.kind);
    if (AFFILIATE_CODES.has(code) && !userTest) {
      const key = `affiliate_failures_${job.marketplace}`;
      const streak = Number(this.store.setting(key, '0')) + 1;
      if (streak >= AFFILIATE_STREAK_LIMIT) {
        this.store.setSetting(key, '0');
        this.suspendStore(
          job.marketplace,
          `O gerador de links de afiliado falhou em ${streak} produtos seguidos. Confira se a conta de afiliado está conectada no navegador.`,
        );
        return;
      }
      this.store.setSetting(key, String(streak));
    } else if (
      userTest ||
      ACCOUNT_CODES.has(code) ||
      !(productJob
        ? PRODUCT_CODES.has(code) || TRANSIENT_CODES.has(code)
        : TRANSIENT_CODES.has(code))
    ) {
      // A test the user asked for, an account problem or an unknown failure: the store waits.
      this.suspendStore(job.marketplace, reason);
      return;
    }
    if (job.kind !== 'refresh' || !job.delivery_id) return;
    // Transient failures are read again by preflight; a product problem, or the same delivery
    // failing several refreshes in a row, blocks only that delivery.
    const failures = this.store
      .prepare(
        "SELECT count(*) AS n FROM browser_jobs WHERE kind='refresh' AND delivery_id=? AND state='failed' AND id > COALESCE((SELECT max(id) FROM browser_jobs WHERE kind='refresh' AND delivery_id=? AND state='done'),0)",
      )
      .get(job.delivery_id, job.delivery_id).n;
    const productOnly = PRODUCT_CODES.has(code);
    if (productOnly || failures >= REFRESH_FAILURE_LIMIT) {
      this.store.blockDelivery(job.delivery_id, reason);
      if (productOnly)
        this.store
          .prepare(
            "UPDATE platform_observations SET stock_status='unknown' WHERE (marketplace,product_key,variant) IN (SELECT o.marketplace,o.product_key,o.variant FROM offers o JOIN deliveries d ON d.offer_id=o.id WHERE d.id=?)",
          )
          .run(job.delivery_id);
    }
  }
  finishJob(job, result, receiptHash) {
    const id = job.id;
    const diagnostic = JSON.parse(job.payload).diagnostic === true;
    this.store.transaction(() => {
      if (job.kind === 'search' && diagnostic) {
        requireValue(Array.isArray(result.urls) && result.urls.length <= 20);
        const productUrl = result.urls.find(
          (u) => detectMarketplace(u) === job.marketplace && extractProductKey(job.marketplace, u),
        );
        if (productUrl)
          this.addJob(job.marketplace, 'validate', {
            productUrl,
            diagnostic: true,
            diagnosticOf: job.id,
          });
      } else if (job.kind === 'search') {
        requireValue(Array.isArray(result.urls) && result.urls.length <= 20);
        const topic = this.topics().find((t) => t.id === job.topic_id);
        // A niche search has no topic; an extra-terms search stops with its topic.
        const active = job.topic_id === null || topic?.enabled;
        if (active)
          for (const productUrl of new Set(result.urls)) {
            // One unrecognised link must not discard the search or suspend the store.
            if (
              detectMarketplace(productUrl) !== job.marketplace ||
              !extractProductKey(job.marketplace, productUrl)
            )
              continue;
            const exists = this.store
              .prepare(
                "SELECT 1 FROM browser_jobs WHERE marketplace=? AND payload IN (?,?) AND topic_id IS ? AND state IN ('pending','running')",
              )
              .get(
                job.marketplace,
                JSON.stringify({ productUrl }),
                JSON.stringify({ productUrl, apiLink: true }),
                job.topic_id,
              );
            if (!exists)
              this.addJob(job.marketplace, 'product', { productUrl }, { topicId: job.topic_id });
          }
        const { keyword } = JSON.parse(job.payload);
        this.recordRead(job, {
          decision: 'search',
          title: keyword,
          reason: active
            ? `${new Set(result.urls).size} produto(s) encontrado(s) para "${keyword}"`
            : 'Termos extras desativados; resultados ignorados',
        });
      } else this.observe(job, result);
      this.store.prepare("UPDATE browser_jobs SET state='done',result=? WHERE id=?").run(
        JSON.stringify({
          ok: true,
          completedAt: new Date(this.now()).toISOString(),
          receiptHash,
          steps: cleanSteps(result.steps),
        }),
        id,
      );
    });
  }
  observe(job, result) {
    const o = result.observation,
      requestedPayload = JSON.parse(job.payload),
      requested = requestedPayload.productUrl;
    requireValue(o && o.affiliateObserved === true && typeof o.observedAt === 'string');
    this.store.setSetting(`affiliate_failures_${job.marketplace}`, '0');
    const age = this.now() - Date.parse(o.observedAt);
    requireValue(
      Number.isFinite(age) &&
        age >= -5000 &&
        age <= 60000 &&
        ['available', 'unavailable', 'unknown'].includes(o.stockStatus),
    );
    const affiliateEnv =
      job.marketplace === 'amazon'
        ? { AMAZON_PARTNER_TAG: new URL(o.affiliateUrl).searchParams.get('tag') || '' }
        : {};
    const normalized = normalizeOfferInput(
      {
        ...o,
        available: undefined,
        marketplace: job.marketplace,
        affiliateConfirmed: true,
        price: o.priceCents / 100,
      },
      affiliateEnv,
    );
    requireValue(
      Number.isSafeInteger(o.priceCents) &&
        o.priceCents > 0 &&
        (normalized.productKey === extractProductKey(job.marketplace, requested) ||
          catalogListingOf(job.marketplace, requested, o.productUrl) === normalized.productKey),
      'product_marketplace_mismatch',
    );
    requireValue(typeof o.priceCondition === 'string' && o.priceCondition.length <= 1000);
    const previous = this.store
      .prepare(
        'SELECT * FROM platform_observations WHERE marketplace=? AND product_key=? AND variant=?',
      )
      .get(job.marketplace, normalized.productKey, normalized.variant);
    requireValue(
      !previous || Date.parse(previous.observed_at) <= Date.parse(o.observedAt),
      'browser_import_stale',
    );
    let offer,
      created = false,
      revised = false;
    if (job.kind === 'refresh') {
      const delivery = this.store
        .prepare('SELECT offer_id FROM deliveries WHERE id=?')
        .get(job.delivery_id);
      offer = delivery && this.store.getOffer(delivery.offer_id);
      requireValue(
        offer &&
          offer.marketplace === job.marketplace &&
          offer.product_key === normalized.productKey &&
          offer.variant === normalized.variant,
        'affiliate_product_mismatch',
      );
    } else
      offer = this.store
        .prepare(
          "SELECT * FROM offers WHERE marketplace=? AND product_key=? AND variant=? AND source='browser' AND discarded_at IS NULL ORDER BY id DESC LIMIT 1",
        )
        .get(job.marketplace, normalized.productKey, normalized.variant);
    this.store
      .prepare(
        `INSERT INTO platform_observations(marketplace,product_key,variant,product_url,price_cents,stock_status,observed_at,price_condition)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(marketplace,product_key,variant) DO UPDATE SET product_url=excluded.product_url,price_cents=excluded.price_cents,stock_status=excluded.stock_status,observed_at=excluded.observed_at,price_condition=excluded.price_condition`,
      )
      .run(
        job.marketplace,
        normalized.productKey,
        normalized.variant,
        normalized.productUrl,
        o.priceCents,
        o.stockStatus,
        o.observedAt,
        o.priceCondition,
      );
    this.store.recordPrice({
      observedAt: o.observedAt,
      marketplace: job.marketplace,
      productKey: normalized.productKey,
      variant: normalized.variant,
      priceCents: o.priceCents,
      priceCondition: o.priceCondition,
    });
    // A monitor read only becomes an offer when the price reached the target and the page
    // shows the product available; the offer then meets the group filters like any other.
    const monitor = requestedPayload.monitorId
      ? this.store
          .prepare('SELECT * FROM price_monitors WHERE id=?')
          .get(Number(requestedPayload.monitorId))
      : null;
    let monitorReason = '';
    if (requestedPayload.monitorId) {
      if (monitor?.enabled && o.stockStatus === 'available' && o.priceCents > monitor.target_cents)
        monitorReason = `Monitor: ${money(o.priceCents)} acima do alvo ${money(monitor.target_cents)}`;
      else if (!monitor?.enabled) monitorReason = 'Monitor desligado';
      if (monitor)
        this.store
          .prepare('UPDATE price_monitors SET last_price_cents=?,last_checked_at=? WHERE id=?')
          .run(o.priceCents, new Date(this.now()).toISOString(), monitor.id);
    }
    const topic = this.topics().find((t) => t.id === job.topic_id);
    const sourceNiches = [
      this.store
        .prepare('SELECT niche FROM offer_sources WHERE id=?')
        .get(Number(requestedPayload.sourceId) || 0)?.niche,
    ].filter(Boolean);
    const pageFields = observedPageFields(o);
    const createObservedOffer = (editorial = {}) => {
      const created = this.store.createOffer(
        {
          ...o,
          ...editorial,
          oldPrice: pageFields.oldPrice,
          pageCoupon: pageFields.pageCoupon,
          couponRules: pageFields.couponRules,
          available: undefined,
          marketplace: job.marketplace,
          affiliateConfirmed: true,
          price: o.priceCents / 100,
          note: editorial.note ?? o.priceCondition,
        },
        { env: affiliateEnv },
      );
      this.storeNichesAndScore(created, sourceNiches);
      return this.store.setOfferEvidence(created.id, {
        verifiedAt: o.observedAt,
        stockStatus: o.stockStatus,
      });
    };
    if (
      job.kind === 'refresh' &&
      offer?.published_at &&
      o.stockStatus === 'available' &&
      (o.priceCents > offer.price_cents ||
        (previous && previous.price_condition !== o.priceCondition))
    ) {
      const original = offer;
      for (const delivery of this.store
        .prepare("SELECT id FROM deliveries WHERE offer_id=? AND state='queued'")
        .all(original.id)) {
        this.store.blockDelivery(delivery.id, 'Preço ou condição mudou; o envio será reavaliado');
        this.store
          .prepare(
            "UPDATE browser_jobs SET state='cancelled',error='Aprovação substituída por nova revisão' WHERE delivery_id=? AND id!=? AND kind='refresh' AND state IN ('pending','running')",
          )
          .run(delivery.id, job.id);
      }
      // Preserve the published offer and sent/uncertain history; the new revision is re-evaluated.
      revised = true;
      offer = createObservedOffer({
        title: original.title,
        note: original.note === previous?.price_condition ? o.priceCondition : original.note,
      });
      this.store
        .prepare(
          'INSERT OR IGNORE INTO offer_topics SELECT ?,topic_id FROM offer_topics WHERE offer_id=?',
        )
        .run(offer.id, original.id);
      this.store.event('offer_revision_created', offer.id, { previousOfferId: original.id });
    }
    if (offer?.source === 'browser' && !offer.published_at) {
      if (
        job.kind !== 'refresh' &&
        normalized.affiliateUrl !== offer.affiliate_url &&
        !this.store
          .prepare(
            "SELECT 1 FROM deliveries WHERE offer_id=? AND state IN ('sending','sent','uncertain')",
          )
          .get(offer.id)
      ) {
        this.store
          .prepare('UPDATE offers SET affiliate_url=?,affiliate_validation=? WHERE id=?')
          .run(normalized.affiliateUrl, normalized.affiliateValidation, offer.id);
        for (const delivery of this.store
          .prepare("SELECT id FROM deliveries WHERE offer_id=? AND state='queued'")
          .all(offer.id))
          this.store.blockDelivery(
            delivery.id,
            'Link afiliado atualizado; o envio será reavaliado',
          );
      }
      if (
        normalized.imageUrl &&
        normalized.imageUrl !== offer.image_url &&
        !this.store
          .prepare(
            "SELECT 1 FROM deliveries WHERE offer_id=? AND state IN ('sending','sent','uncertain')",
          )
          .get(offer.id)
      ) {
        this.store
          .prepare('UPDATE offers SET image_url=? WHERE id=?')
          .run(normalized.imageUrl, offer.id);
        for (const delivery of this.store
          .prepare("SELECT id FROM deliveries WHERE offer_id=? AND state='queued'")
          .all(offer.id))
          this.store.blockDelivery(delivery.id, 'Imagem atualizada; o envio será reavaliado');
      }
      const evidence = this.store.evidenceFor(offer);
      this.store
        .prepare('UPDATE offers SET old_price_cents=?,page_coupon=?,coupon_rules=? WHERE id=?')
        .run(
          pageFields.oldPrice === null ? null : Math.round(pageFields.oldPrice * 100),
          pageFields.pageCoupon,
          JSON.stringify(pageFields.couponRules),
          offer.id,
        );
      this.store.updateCapturePrice(offer.id, evidence);
      this.storeNichesAndScore(
        this.store.getOffer(offer.id),
        // Never drop a niche the offer already has (e.g. the one its source gave it).
        [...sourceNiches, ...parse(offer.niches)],
      );
      if (
        previous &&
        offer.note === previous.price_condition &&
        previous.price_condition !== o.priceCondition
      )
        this.store.prepare('UPDATE offers SET note=? WHERE id=?').run(o.priceCondition, offer.id);
      for (const delivery of this.store
        .prepare("SELECT * FROM deliveries WHERE offer_id=? AND state='queued'")
        .all(offer.id)) {
        const meta = JSON.parse(delivery.approved_metadata);
        if (
          o.priceCents > delivery.approved_price_cents ||
          o.priceCondition !== meta.priceCondition
        )
          this.store.blockDelivery(delivery.id, 'Preço ou condição mudou; o envio será reavaliado');
      }
    }
    if (job.kind === 'refresh') {
      requireValue(offer, 'offer_not_found');
    } else if (
      o.stockStatus === 'available' &&
      // Automatic tests and "Testar agora" check the store; they must not add offers.
      !requestedPayload.diagnostic &&
      !requestedPayload.probe &&
      !monitorReason
    ) {
      if (
        !offer ||
        (offer.published_at &&
          this.groups().some(
            (g) =>
              g.enabled &&
              repeatAllowed(
                this.store.lastPublication(
                  normalized.productKey,
                  normalized.variant,
                  g.id,
                  job.marketplace,
                ),
                o.priceCents,
                this.now(),
              ),
          ))
      ) {
        offer = createObservedOffer();
        created = true;
      }
      if (offer && topic)
        this.store
          .prepare('INSERT OR IGNORE INTO offer_topics VALUES(?,?)')
          .run(offer.id, topic.id);
    }
    if (job.kind === 'validate')
      requireValue(o.stockStatus === 'available', 'stock_confirmation_required');
    const decision = (() => {
      const inStock = o.stockStatus === 'available';
      const stockReason =
        o.stockStatus === 'unavailable'
          ? 'Produto indisponível na página'
          : 'Estoque não confirmado na página';
      if (job.kind === 'refresh') {
        if (revised)
          return {
            decision: 'refresh',
            reason: 'Preço ou condição mudou; envio cancelado e oferta reavaliada',
          };
        if (!inStock) return { decision: 'refresh', reason: `${stockReason} antes do envio` };
        return { decision: 'refresh', reason: 'Preço e estoque confirmados antes do envio' };
      }
      if (job.kind === 'validate')
        return { decision: 'validate', reason: 'Teste de conexão concluído' };
      if (!inStock) return { decision: 'discarded', reason: stockReason };
      if (monitorReason) return { decision: 'discarded', reason: monitorReason };
      // The offer is kept for the groups' filters; it counts as discarded when no group takes it now.
      const rejection = offer
        ? this.groupRejections(
            this.store.getOffer(offer.id),
            this.groups().filter((g) => g.enabled),
          )
        : '';
      if (rejection) return { decision: 'discarded', reason: rejection };
      if (created) return { decision: 'offer', reason: 'Nova oferta registrada' };
      if (offer?.published_at)
        return {
          decision: 'offer',
          reason: 'Já enviado; repetir só após 72 horas ou queda adicional de 10%',
        };
      return { decision: 'offer', reason: 'Oferta existente atualizada' };
    })();
    this.recordRead(job, {
      ...decision,
      productKey: normalized.productKey,
      variant: normalized.variant,
      productUrl: normalized.productUrl,
      title: o.title,
      priceCents: o.priceCents,
      priceCondition: o.priceCondition,
      stockStatus: o.stockStatus,
      affiliateUrl: normalized.affiliateUrl,
      offerId: offer?.id ?? null,
      diagnostics: o.evidence && typeof o.evidence === 'object' ? o.evidence : {},
    });
    if (job.kind === 'validate')
      this.store
        .prepare(
          "UPDATE store_connections SET state='ready',last_error='',validated_at=?,last_seen_at=? WHERE marketplace=?",
        )
        .run(o.observedAt, o.observedAt, job.marketplace);
    else
      this.store
        .prepare('UPDATE store_connections SET last_seen_at=? WHERE marketplace=?')
        .run(o.observedAt, job.marketplace);
  }
  // Why no enabled group takes the offer; '' when at least one does or there is no group.
  groupRejections(offer, groups) {
    const reasons = groups.map((g) => automaticDiscardReason(g, offer));
    if (!groups.length || !reasons.every(Boolean)) return '';
    return groups.length === 1
      ? reasons[0]
      : groups.map((g, i) => `${g.name}: ${reasons[i]}`).join(' · ');
  }
  // Niches and score are fixed from what the store page showed, once per read of the offer.
  // `extraNiches` joins the classified ones (the niche of the source the product came from).
  storeNichesAndScore(offer, extraNiches = []) {
    const { score } = scoreOffer({
      title: offer.title,
      marketplace: offer.marketplace,
      priceCents: offerPriceCents(offer),
      oldPriceCents: offer.old_price_cents,
      hasCoupon: Boolean(offer.page_coupon || offer.coupon),
      imageUrl: offer.image_url,
      lowestPrice: this.store.isLowestPrice(offer),
    });
    this.store
      .prepare('UPDATE offers SET niches=?,score=? WHERE id=?')
      .run(
        JSON.stringify([...new Set([...classifyNiches(offer.title), ...extraNiches])]),
        score,
        offer.id,
      );
  }
  async preflight(job) {
    if (job.mode === 'automatic') {
      const check = checkAutomaticDelivery(
        this.store,
        this.store.getOffer(job.offer_id),
        job.delivery_destination,
      );
      if (!check.allowed) {
        this.store.blockDelivery(job.delivery_id, check.reason);
        return check;
      }
    }
    if (job.source === 'browser') {
      const refresh =
        job.refresh_job_id &&
        this.store.prepare('SELECT * FROM browser_jobs WHERE id=?').get(job.refresh_job_id);
      const connection = this.store
        .prepare('SELECT * FROM store_connections WHERE marketplace=?')
        .get(job.marketplace);
      if (connection?.state !== 'ready')
        return {
          allowed: false,
          reason: 'Conexão da loja suspensa; valide novamente em Configurações',
          retryAfterMs: 15000,
        };
      const recovered =
        refresh?.state === 'failed' &&
        (refresh.error === LEASE_EXPIRED ||
          RETRY_CODES.has(JSON.parse(refresh.result || '{}').code) ||
          Date.parse(connection.validated_at) > Date.parse(refresh.created_at));
      if (
        !refresh ||
        recovered ||
        (refresh.state === 'done' &&
          this.now() -
            Date.parse(JSON.parse(refresh.result || '{}').completedAt || refresh.created_at) >
            60000)
      ) {
        const id = this.addJob(
          job.marketplace,
          'refresh',
          { productUrl: job.product_url },
          { deliveryId: job.delivery_id },
        );
        this.store
          .prepare('UPDATE deliveries SET refresh_job_id=? WHERE id=?')
          .run(id, job.delivery_id);
        return {
          allowed: false,
          reason: 'Atualizando preço e disponibilidade antes do envio',
          retryAfterMs: 15000,
        };
      }
      if (refresh.state !== 'done')
        return {
          allowed: false,
          reason: refresh.error || 'Aguardando atualização pelo navegador',
          retryAfterMs: 15000,
        };
    }
    return this.policy.preflight(job);
  }
  tick(force = false) {
    if (!this.store.operationActive()) return;
    this.queueMonitors();
    if (!force && Date.parse(this.store.setting('next_search_at', '1970-01-01')) > this.now())
      return;
    if (
      this.store
        .prepare(
          // Only reads the browser can still take count: a job of a suspended store must not
          // stop the searches of every other store.
          "SELECT 1 FROM browser_jobs j JOIN store_connections c ON c.marketplace=j.marketplace WHERE j.state IN ('pending','running') AND j.kind IN ('search','product') AND json_extract(j.payload,'$.monitorId') IS NULL AND c.state='ready'",
        )
        .get()
    )
      return;
    let created = 0;
    for (const { marketplace, keyword, niche, topicId, minDiscount } of this.searchPlan()) {
      if (!this.connectionReady(marketplace)) continue;
      this.addJob(marketplace, 'search', { keyword, niche, minDiscount }, { topicId });
      created++;
    }
    // A store suspended by a failed read is tested again once per cycle with its last product,
    // so a session restored in the browser brings the operation back without the user.
    let probes = 0;
    for (const marketplace of this.searchStores()) {
      const connection = this.store
        .prepare('SELECT state FROM store_connections WHERE marketplace=?')
        .get(marketplace);
      if (connection?.state !== 'attention') continue;
      const testing = this.store
        .prepare(
          "SELECT 1 FROM browser_jobs WHERE marketplace=? AND state IN ('pending','running') AND (kind='validate' OR json_extract(payload,'$.diagnostic')=1)",
        )
        .get(marketplace);
      const known = this.store
        .prepare(
          'SELECT product_url FROM platform_observations WHERE marketplace=? ORDER BY observed_at DESC LIMIT 1',
        )
        .get(marketplace);
      if (testing || !known) continue;
      this.addJob(marketplace, 'validate', { productUrl: known.product_url, probe: true });
      probes++;
    }
    if (!created && !probes) return;
    if (!created) {
      this.store.setSetting('next_search_at', new Date(this.now() + 1800000).toISOString());
      return;
    }
    this.store.setSetting('last_search_at', new Date(this.now()).toISOString());
    this.store.setSetting('next_search_at', new Date(this.now() + 1800000).toISOString());
  }
  // Price monitors. Each watched product is read again once every 6 hours.
  monitors() {
    return this.store
      .prepare('SELECT * FROM price_monitors ORDER BY id')
      .all()
      .map((m) => ({
        id: m.id,
        marketplace: m.marketplace,
        productUrl: m.product_url,
        productKey: m.product_key,
        targetCents: m.target_cents,
        enabled: Boolean(m.enabled),
        lastPriceCents: m.last_price_cents,
        lastCheckedAt: m.last_checked_at,
        createdAt: m.created_at,
        lowestPriceCents: this.monitorLowest(m),
      }));
  }
  // Lowest price seen: for the variant of the last read when known, else across variants.
  monitorLowest(m) {
    const last = this.store
      .prepare(
        'SELECT variant FROM price_history WHERE marketplace=? AND product_key=? ORDER BY observed_at DESC, id DESC LIMIT 1',
      )
      .get(m.marketplace, m.product_key);
    if (!last) return null;
    return this.store.lowestPrice(m.marketplace, m.product_key, last.variant).lowest;
  }
  // Adding a product already watched reactivates it and updates the target.
  addMonitor({ productUrl, targetCents }) {
    requireValue(typeof productUrl === 'string' && productUrl.length <= 2048, 'invalid_url');
    const marketplace = detectMarketplace(productUrl);
    const productKey = marketplace && extractProductKey(marketplace, productUrl);
    requireValue(productKey && Object.hasOwn(STORES, marketplace), 'invalid_url');
    requireValue(Number.isSafeInteger(targetCents) && targetCents > 0, 'invalid_target');
    const existing = this.store
      .prepare('SELECT id FROM price_monitors WHERE marketplace=? AND product_key=?')
      .get(marketplace, productKey);
    if (existing) {
      this.store
        .prepare('UPDATE price_monitors SET target_cents=?,enabled=1,product_url=? WHERE id=?')
        .run(targetCents, productUrl, existing.id);
      return this.monitors().find((m) => m.id === existing.id);
    }
    const r = this.store
      .prepare(
        'INSERT INTO price_monitors(marketplace,product_url,product_key,target_cents,created_at) VALUES(?,?,?,?,?)',
      )
      .run(marketplace, productUrl, productKey, targetCents, new Date(this.now()).toISOString());
    return this.monitors().find((m) => m.id === Number(r.lastInsertRowid));
  }
  // Turning a monitor off keeps its row and history.
  disableMonitor(id) {
    const r = this.store.prepare('UPDATE price_monitors SET enabled=0 WHERE id=?').run(Number(id));
    requireValue(r.changes === 1, 'monitor_not_found');
    return this.monitors().find((m) => m.id === Number(id));
  }
  // Enabled monitors not checked (nor queued) in the last 6 hours become product reads, at most
  // 12 per cycle; the extension takes them at its normal pace.
  queueMonitors() {
    const cutoff = new Date(this.now() - 6 * 3600000).toISOString();
    const due = this.store
      .prepare(
        'SELECT * FROM price_monitors WHERE enabled=1 AND (last_checked_at IS NULL OR last_checked_at<=?) ORDER BY last_checked_at IS NOT NULL, last_checked_at, id',
      )
      .all(cutoff);
    let created = 0;
    for (const m of due) {
      if (created >= 12) break;
      if (!this.connectionReady(m.marketplace)) continue;
      // A read queued or tried in the last 6 hours (done or failed) is not repeated, and a
      // product with a pending read is never queued twice.
      const recent = this.store
        .prepare(
          "SELECT 1 FROM browser_jobs WHERE marketplace=? AND kind='product' AND json_extract(payload,'$.monitorId')=? AND created_at>? LIMIT 1",
        )
        .get(m.marketplace, m.id, cutoff);
      if (recent || this.productJobPending(m.marketplace, m.product_key)) continue;
      this.addJob(m.marketplace, 'product', { productUrl: m.product_url, monitorId: m.id });
      created++;
    }
    return created;
  }
  productJobPending(marketplace, key) {
    return this.store
      .prepare(
        "SELECT payload FROM browser_jobs WHERE marketplace=? AND kind='product' AND state IN ('pending','running')",
      )
      .all(marketplace)
      .some((j) => {
        const u = JSON.parse(j.payload).productUrl;
        return typeof u === 'string' && extractProductKey(marketplace, u) === key;
      });
  }
  // Offer sources (Telegram channels, Promobit categories). Third-party sources are born off.
  sources() {
    return this.store
      .prepare('SELECT * FROM offer_sources ORDER BY id')
      .all()
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        address: s.address,
        label: s.label,
        niche: s.niche,
        enabled: Boolean(s.enabled),
        lastReadAt: s.last_read_at,
        lastError: s.last_error,
      }));
  }
  addSource({ kind, address, niche = '' }) {
    requireValue(kind === 'telegram');
    const channel = telegramChannel(address);
    requireValue(channel, 'invalid_source_channel');
    requireValue(
      typeof niche === 'string' && (niche === '' || NICHES_BY_ID.has(niche)),
      'invalid_source_niche',
    );
    requireValue(
      !this.store.prepare('SELECT 1 FROM offer_sources WHERE address=?').get(channel),
      'source_exists',
    );
    const r = this.store
      .prepare(
        "INSERT INTO offer_sources(kind,address,label,niche,enabled) VALUES('telegram',?,?,?,0)",
      )
      .run(channel, `@${channel}`, niche);
    return this.sources().find((s) => s.id === Number(r.lastInsertRowid));
  }
  setSourceEnabled(id, enabled) {
    requireValue(typeof enabled === 'boolean');
    const r = this.store
      .prepare('UPDATE offer_sources SET enabled=? WHERE id=?')
      .run(enabled ? 1 : 0, Number(id));
    requireValue(r.changes === 1, 'source_not_found');
    return this.sources().find((s) => s.id === Number(id));
  }
  // Reads each enabled source not read in the last 30 minutes, one at a time, and turns the
  // store links it finds into product reads. A failing source records its error and waits the
  // same 30 minutes. Calls do not overlap.
  async readSources({ fetchImpl = globalThis.fetch } = {}) {
    if (this.readingSources || !this.store.operationActive()) return { jobs: 0 };
    this.readingSources = true;
    let jobs = 0;
    try {
      const due = new Date(this.now() - 1800000).toISOString();
      const sources = this.store
        .prepare(
          'SELECT * FROM offer_sources WHERE enabled=1 AND (last_read_at IS NULL OR last_read_at<=?) ORDER BY id',
        )
        .all(due);
      for (const source of sources) {
        let error = '';
        try {
          jobs += await this.queueSourceLinks(source, fetchImpl);
        } catch (e) {
          const message = String(e?.message ?? '');
          error = /^(A fonte respondeu|Canal do Telegram|Promobit recusou|Tipo de fonte)/.test(
            message,
          )
            ? message
            : /fetch failed|timeout|aborted|ECONN|ENOTFOUND|network/i.test(message)
              ? 'Não foi possível acessar a fonte.'
              : 'Erro inesperado ao ler a fonte.';
        }
        this.store
          .prepare('UPDATE offer_sources SET last_read_at=?,last_error=? WHERE id=?')
          .run(new Date(this.now()).toISOString(), error, source.id);
      }
    } finally {
      this.readingSources = false;
    }
    return { jobs };
  }
  async queueSourceLinks(source, fetchImpl) {
    let created = 0;
    for (const { url } of await readSource(source, { fetchImpl })) {
      // Third-party affiliate tags never travel: the link comes back clean and the user's own
      // tag is added by the store page's generator.
      const productUrl = await resolveStoreLink(url, { fetchImpl }).catch(() => null);
      const marketplace = productUrl && detectMarketplace(productUrl);
      const key = marketplace && extractProductKey(marketplace, productUrl);
      if (!key || !this.connectionReady(marketplace)) continue;
      const pending = this.productJobPending(marketplace, key);
      const recent = this.store
        .prepare(
          'SELECT observed_at FROM platform_observations WHERE marketplace=? AND product_key=?',
        )
        .all(marketplace, key)
        .some((o) => this.now() - Date.parse(o.observed_at) < 86400000);
      if (pending || recent) continue;
      this.addJob(marketplace, 'product', { productUrl, sourceId: source.id });
      created++;
    }
    return created;
  }
  start() {
    if (!this.timer)
      this.timer = setInterval(() => {
        try {
          this.automation.tick();
          this.tick();
        } catch (e) {
          console.error('Search cycle failed', e.message);
        }
        this.readSources().catch((e) => console.error('Source read failed', e.message));
      }, 30000);
  }
  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}
