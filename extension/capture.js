// Generated from src/shared. Run npm run build:extension.
class CaptureError extends Error {
  constructor(code) {
    super(code);
  }
}
export const webMessages = {
  source_browser_login_attempt_limit:
    'Mercado Livre: limite de tentativas de login atingido. Piloto suspenso. A página não informa prazo; retome somente após o acesso ser liberado.',
  source_browser_closed: 'Abra o navegador dedicado e conecte sua conta de afiliado.',
  source_browser_login_required: 'Faça login no Mercado Livre no navegador dedicado.',
  source_browser_challenge:
    'O Mercado Livre pediu verificação no navegador. A coleta foi interrompida.',
  source_browser_layout_changed:
    'A página não apresentou dados que possamos validar. Confira o navegador.',
  source_browser_identity_unknown:
    'Não foi possível confirmar o anúncio e a variante. Produto permanece pendente.',
  source_browser_price_ambiguous:
    'Preço ou condição de pagamento ambíguos. Produto permanece pendente.',
  source_browser_busy: 'O navegador está em uso. Aguarde o término do piloto.',
  source_browser_access_denied:
    'O Mercado Livre bloqueou a leitura da página (403). Nenhum preço foi presumido.',
};

export function marketUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new CaptureError('source_invalid_product');
  }
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    !/(^|\.)mercadolivre\.com\.br$/.test(u.hostname)
  )
    throw new CaptureError('source_invalid_product');
  return u;
}
export function listingId(raw) {
  try {
    const u = marketUrl(raw),
      fragment = new URLSearchParams(u.hash.slice(1));
    const selected =
      u.searchParams.get('wid') ||
      fragment.get('wid') ||
      u.searchParams.get('pdp_filters')?.match(/(?:^|\|)item_id:(MLB\d+)(?:\||$)/i)?.[1];
    if (/^MLB\d+$/.test(selected || '')) return selected;
    if (u.pathname.includes('/p/')) return null;
    return (
      u.pathname
        .match(/(?:^|\/)MLB-?(\d+)(?:-|\/|$)/i)?.[0]
        .match(/MLB-?(\d+)/i)?.[1]
        ?.replace(/^/, 'MLB') || null
    );
  } catch {
    return null;
  }
}
export function cleanProductUrl(raw, id = listingId(raw)) {
  const u = marketUrl(raw);
  if (!id) throw new CaptureError('source_browser_identity_unknown');
  const fragment = new URLSearchParams(u.hash.slice(1));
  const wid =
    u.searchParams.get('wid') || fragment.get('wid') || (u.pathname.includes('/p/') ? id : null);
  const selectors = ['variation', 'variation_id', 'attributes']
    .map((k) => [k, u.searchParams.get(k) || fragment.get(k)])
    .filter(([, v]) => v);
  u.search = '';
  u.hash = '';
  if (wid) u.searchParams.set('wid', wid);
  for (const [key, value] of selectors) u.searchParams.set(key, value);
  return u.href;
}
export function brlCents(fraction, cents = '') {
  if (!/^\d+(?:\.\d{3})*$/.test(String(fraction).trim()) || !/^\d{0,2}$/.test(String(cents).trim()))
    throw new CaptureError('source_browser_price_ambiguous');
  const value =
    Number(String(fraction).replaceAll('.', '')) * 100 + Number(String(cents).padEnd(2, '0'));
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new CaptureError('source_browser_price_ambiguous');
  return value;
}

// Runs inside a page; deliberately reads only product fields, never cookies or credentials.
export function extractMarketDocument() {
  const text = document.body?.innerText || '';
  const loginAttemptLimit =
    /limite de tentativas|demasiados intentos|too many (?:login )?attempts/i.test(text);
  // Background anti-bot widgets are common on product pages. Only visible
  // challenges or explicit blocking pages should stop a capture.
  const rendered = (el) => {
    if (!el || el.closest('[hidden],[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    for (let e = el; e; e = e.parentElement) {
      const st = getComputedStyle(e);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)
        return false;
    }
    return true;
  };
  const visible = (el) => {
    if (!rendered(el)) return false;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const productVisible =
    visible(document.querySelector('h1.ui-pdp-title')) ||
    Array.from(document.querySelectorAll('.poly-card')).some(visible);
  const instruction =
    /confirme que voc[eê] [eé] humano|verifique que voc[eê] [eé] humano|verify (?:that )?you are human/i;
  const denial = /hubo un error accediendo|acesso negado|access denied/i;
  const headings = Array.from(document.querySelectorAll('h1:not(.ui-pdp-title),h2,[role="dialog"]'))
    .filter(visible)
    .map((e) => e.innerText.trim());
  const blockingHeading = headings.some(
    (t) => t.length < 250 && (instruction.test(t) || denial.test(t)),
  );
  const blockingPage =
    !productVisible && text.length < 2000 && (instruction.test(text) || denial.test(text));
  const challengeFrame = Array.from(
    document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]'),
  ).some((e) => {
    if (!visible(e)) return false;
    const r = e.getBoundingClientRect();
    const src = e.getAttribute('src') || '',
      title = e.getAttribute('title') || '';
    return (
      /bframe|\/challenge/i.test(src) ||
      /challenge|desafio|verifica/i.test(title) ||
      (r.width > 200 && r.height > 120 && !/anchor|invisible/i.test(src))
    );
  });
  const challengeContainer = Array.from(
    document.querySelectorAll(
      '[data-testid="captcha"],[data-testid="captcha-challenge"],#captcha,#challenge-container',
    ),
  ).some(
    (e) =>
      visible(e) &&
      (instruction.test(e.innerText) || Boolean(e.querySelector('iframe,input,button'))),
  );
  const challenge = challengeFrame || challengeContainer || blockingHeading || blockingPage;
  const challengeReason =
    challengeFrame || challengeContainer
      ? 'visible_challenge'
      : blockingHeading || blockingPage
        ? denial.test(text)
          ? 'page_denied'
          : 'verification_page'
        : null;
  const login =
    /\/login|\/registration|\/auth\/|\/jms\//i.test(location.pathname) ||
    Boolean(document.querySelector('input[type="password"]'));
  const money = (parent) => {
    if (!rendered(parent)) return null;
    const fractions = parent.querySelectorAll('.andes-money-amount__fraction');
    if (fractions.length !== 1) return null;
    return {
      fraction: fractions[0].textContent.trim(),
      cents: parent.querySelector('.andes-money-amount__cents')?.textContent.trim() || '',
      currency:
        parent.querySelector('.andes-money-amount__currency-symbol')?.textContent.trim() || '',
      context: parent.innerText || '',
    };
  };
  const cards = Array.from(document.querySelectorAll('.poly-card'))
    .slice(0, 100)
    .map((card) => {
      const a = card.querySelector('a.poly-component__title');
      const img = card.querySelector('img');
      return {
        title: a?.textContent.trim() || '',
        url: a?.href || '',
        itemId:
          card.getAttribute('data-item-id') ||
          card.querySelector('[data-item-id]')?.getAttribute('data-item-id') ||
          '',
        image: img?.getAttribute('data-src') || img?.src || '',
        price: money(card.querySelector('.poly-price__current')),
        condition: card.querySelector('.poly-price__current')?.parentElement?.innerText || '',
      };
    });
  const main = document.querySelector('main') || document;
  const selectedSeller = Array.from(main.querySelectorAll('input[type="radio"]')).find(
    (e) => e.checked && /^MLB\d+$/.test(e.id),
  );
  const selectedOffer = selectedSeller?.closest('li');
  const priceBlocks = Array.from((selectedOffer || main).querySelectorAll('.ui-pdp-price')).filter(
    (e) =>
      rendered(e) &&
      (selectedOffer || !e.closest('.ui-pdp-buy-box-offers__offer-list-item,.poly-card')),
  );
  const prices = priceBlocks.flatMap((block, index) => {
    const primary = block.querySelector('.ui-pdp-price__second-line');
    const context =
      (primary?.closest('.ui-pdp-price__price-breakdown-inline') || primary)?.innerText || '';
    const value = money(primary);
    const condition = /\bpix\b/i.test(context)
      ? 'Pix'
      : /boleto/i.test(context)
        ? 'Boleto'
        : /cart[aã]o de cr[eé]dito/i.test(context)
          ? 'Cartão de crédito'
          : /[aà] vista/i.test(context)
            ? 'Preço à vista anunciado'
            : 'Preço anunciado';
    const options = value ? [{ ...value, context, kind: 'total', condition }] : [];
    for (const subtitle of block.querySelectorAll('.ui-pdp-price__subtitles p')) {
      const text = subtitle.innerText || '';
      const amounts = Array.from(subtitle.querySelectorAll('.andes-money-amount'));
      const installments = text.match(/\bem\s+(\d{1,2})\s*x\b/i);
      // Only an explicit alternative TOTAL followed by installments is eligible.
      if (/^\s*ou\b/i.test(text) && installments && amounts.length === 2) {
        const total = money(amounts[0]);
        if (total)
          options.push({
            ...total,
            context: text,
            kind: 'total',
            condition: `Parcelado em ${installments[1]}x${/sem juros/i.test(text) ? ' sem juros' : ''} (preço total)`,
          });
      }
    }
    // The struck-through "De" price of the product's own (first) price block. Other
    // .andes-money-amount--previous nodes on the page belong to recommendations.
    const previous = index === 0 && block.querySelector('s.ui-pdp-price__original-value');
    const oldValue = previous && money(previous);
    if (oldValue) options.push({ ...oldValue, kind: 'old', condition: '' });
    return options;
  });
  // Visible coupon labels of the product page. Read-only: the extension never clicks them.
  const couponTexts = [];
  for (const el of main.querySelectorAll(
    '.ui-vpp-coupons,[class*="coupon"],[class*="cupom"],.ui-pdp-promotions-pill-label',
  )) {
    if (el.closest('.ui-pdp-buy-box-offers__offer-list-item,.poly-card') || !rendered(el)) continue;
    const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (
      t &&
      t.length <= 200 &&
      /cupom|%\s*off|R\$\s*[\d.,]+\s*off/i.test(t) &&
      !couponTexts.includes(t)
    )
      couponTexts.push(t);
  }
  // The page's rendering context is JS, not JSON, but holds exactly one JSON "benefits" object
  // (original price, final price, coupons). Found by brace matching, then parsed.
  let benefits = null;
  try {
    const ctx = document.getElementById('__NORDIC_RENDERING_CTX__')?.textContent || '';
    const start = ctx.indexOf('"benefits":{');
    if (start >= 0) {
      const open = start + '"benefits":'.length;
      let depth = 0,
        inString = false,
        end = -1;
      for (let i = open; i < ctx.length && end < 0; i++) {
        const c = ctx[i];
        if (inString) {
          if (c === '\\') i++;
          else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) end = i + 1;
      }
      if (end > 0) benefits = JSON.parse(ctx.slice(open, end));
    }
  } catch {}
  const identityIds = Array.from(
    main.querySelectorAll(
      'input[name="item_id"],input[name="itemId"],.ui-pdp-buybox [data-item-id],form[data-item-id]',
    ),
  ).map((e) => e.value || e.getAttribute('data-item-id') || '');
  if (selectedSeller) identityIds.push(selectedSeller.id);
  const schemas = [];
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const value = JSON.parse(s.textContent);
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (o['@type'] === 'Product') schemas.push(o);
        if (Array.isArray(o)) o.forEach(walk);
        else if (o['@graph']) walk(o['@graph']);
      };
      walk(value);
    } catch {}
  }
  const purchase =
    selectedOffer ||
    main.querySelector('.ui-pdp-buybox') ||
    main.querySelector('.ui-pdp-container__col.col-2') ||
    main;
  const purchaseText = purchase.innerText || '';
  // Catalog pages list other sellers (each with its own buy button) inside the purchase column.
  // Only the button of the selected offer or of the main buy box speaks for this listing.
  const otherOffers = '.ui-pdp-buy-box-offers__offer-list-item,.ui-pdp-other-sellers,.poly-card';
  // The visible label only: ML puts screen-reader hints inside the button
  // ("Comprar agora. Escolha Voltagem para continuar com sua compra.").
  // Text nodes under display:none/visibility:hidden elements or inside SVG are skipped too.
  const buttonLabel = (e) => {
    const parts = [];
    const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('.andes-visually-hidden,svg')) continue;
      let shown = true;
      for (let x = parent; x && x !== e.parentElement; x = x.parentElement) {
        const st = getComputedStyle(x);
        if (st.display === 'none' || st.visibility === 'hidden') {
          shown = false;
          break;
        }
      }
      if (shown) parts.push(node.data);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  const buyButtons = Array.from(purchase.querySelectorAll('button,a[role="button"]')).filter(
    (e) =>
      rendered(e) &&
      /^comprar agora$/i.test(buttonLabel(e)) &&
      (selectedOffer || !e.closest(otherOffers)),
  );
  // Stock text of other sellers on a catalog page says nothing about this listing.
  let ownText = purchaseText;
  if (!selectedOffer)
    for (const other of purchase.querySelectorAll(otherOffers))
      if (other.innerText) ownText = ownText.split(other.innerText).join(' ');
  const stockSignals = [
    /estoque dispon[ií]vel/i.test(ownText) && 'Estoque disponível',
    /[uú]ltim[ao]s? dispon[ií]ve(?:l|is)/i.test(ownText) && 'Último disponível',
    /\(?\+?\d+\s+dispon[ií]veis\)?/i.test(ownText) && 'Quantidade disponível',
  ].filter(Boolean);
  // On a catalog page (other sellers listed, or one seller selected) the page's schema.org
  // offer describes the buy-box winner, not necessarily this listing: it is not evidence.
  const catalog = Boolean(selectedOffer || main.querySelector(otherOffers));
  const schemaInStock =
    !catalog &&
    schemas.some((sc) =>
      (Array.isArray(sc.offers) ? sc.offers : sc.offers ? [sc.offers] : []).some((o) =>
        /InStock/i.test(String(o?.availability || '')),
      ),
    );
  const variants = Array.from(
    main.querySelectorAll(
      '[data-testid*="variation"] [aria-selected="true"],.ui-pdp-variations__picker [aria-checked="true"],.ui-pdp-variations__selected-label,.ui-pdp-outside_variations__title',
    ),
  )
    .map((e) => e.textContent.trim())
    .filter(Boolean);
  const variationId =
    main.querySelector('input[name="variation_id"],input[name="variationId"]')?.value || '';
  const hasVariants = Boolean(main.querySelector('.ui-pdp-variations,.ui-pdp-outside_variations'));
  const productImage =
    main.querySelector(
      'figure.ui-pdp-gallery__figure img[data-zoom],img.ui-pdp-image[data-zoom]',
    ) ||
    main.querySelector('figure.ui-pdp-gallery__figure img.ui-pdp-image,img.ui-pdp-image') ||
    main.querySelector('figure.ui-pdp-gallery__figure img');
  return {
    url: location.href,
    loginAttemptLimit,
    challenge,
    challengeReason,
    login,
    cards,
    title: main.querySelector('h1.ui-pdp-title')?.textContent.trim() || '',
    image:
      productImage?.getAttribute('data-zoom') ||
      productImage?.currentSrc ||
      productImage?.src ||
      '',
    prices,
    couponTexts,
    benefits,
    identityIds,
    publicListingId:
      main
        .querySelector('.ui-vpp-denounce__info')
        ?.textContent.match(/An[uú]ncio\s*#\s*(\d{6,})/i)?.[1]
        ?.replace(/^/, 'MLB') || '',
    selectedSellerId: selectedSeller?.id || '',
    schemas,
    hasVariants,
    variants,
    variationId,
    stock:
      (stockSignals.length > 0 || schemaInStock) &&
      !/(?:sem estoque|indispon[ií]vel|an[uú]ncio pausado)/i.test(purchaseText),
    stockSignals,
    schemaInStock,
    buyButtonCount: buyButtons.length,
    stockUnavailable:
      /(?:sem estoque|indispon[ií]vel|an[uú]ncio pausado|n[aã]o podemos enviar este produto)/i.test(
        purchaseText,
      ),
    buyEnabled:
      buyButtons.length === 1 &&
      !buyButtons[0].disabled &&
      buyButtons[0].getAttribute('aria-disabled') !== 'true',
    priceContext: main.querySelector('.ui-pdp-price')?.innerText || prices[0]?.context || '',
    heading: main.querySelector('h1')?.textContent.trim() || '',
  };
}

function catalogListing(doc) {
  if (/^MLB\d+$/.test(doc.selectedSellerId || '')) return doc.selectedSellerId;
  const ids = new Set(
    [doc.publicListingId, ...(doc.identityIds || [])].filter((x) => /^MLB\d+$/.test(x || '')),
  );
  return ids.size === 1 ? [...ids][0] : null;
}

const couponWords = /cupom|%\s*off|R\$\s*[\d.,]+\s*off/i;
const cents = (v) => (Number.isFinite(v?.value) && v.value > 0 ? Math.round(v.value * 100) : null);
// Maps the page's "benefits" object. Pure. The Pix entry (payment_discount) is the payment
// condition of the "Por" price, not a coupon; only a product_discount entry is a page coupon.
export function fromEmbeddedState(benefits) {
  const found = { oldPriceCents: null, couponText: '', pageCoupon: null };
  if (!benefits || typeof benefits !== 'object') return found;
  found.oldPriceCents = cents(benefits.original_price);
  const coupon = (Array.isArray(benefits.coupons) ? benefits.coupons : []).find(
    (c) => c?.benefit_type === 'product_discount' && c.source !== 'pix',
  );
  if (!coupon) return found;
  const label = String(coupon.label || '')
    .replace(/\s+/g, ' ')
    .trim();
  const restrictions = (Array.isArray(coupon.restrictions) ? coupon.restrictions : [])
    .map((r) => String(typeof r === 'string' ? r : (r?.label ?? r?.text ?? r?.description ?? '')))
    .map((r) => r.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  found.couponText = [label, ...restrictions].filter(Boolean).join(' · ');
  const d = coupon.discount;
  if ((d?.mode === 'fixed' || d?.mode === 'percent') && Number.isFinite(d.value) && d.value > 0)
    found.pageCoupon = {
      label,
      mode: d.mode,
      value: d.value,
      cap: Number.isFinite(d.cap?.value) ? d.cap.value : null,
      baseCents: cents(coupon.base_price),
    };
  return found;
}

export function snapshotFromDocument(doc, requestedUrl, now = Date.now()) {
  if (doc.loginAttemptLimit) throw new CaptureError('source_browser_login_attempt_limit');
  if (doc.challenge) throw new CaptureError('source_browser_challenge');
  if (doc.login) throw new CaptureError('source_browser_login_required');
  // A catalog link (/p/MLB…) without wid names a product, not a listing. The listing is then
  // the one the page sells in its buy box, and only when the page names exactly one.
  const id =
    listingId(requestedUrl) ||
    (marketUrl(requestedUrl).pathname.includes('/p/') ? catalogListing(doc) : null);
  if (!id) throw new CaptureError('source_browser_identity_unknown');
  if (doc.selectedSellerId && doc.selectedSellerId !== id)
    throw new CaptureError('source_browser_identity_unknown');
  if (doc.publicListingId && doc.publicListingId !== id)
    throw new CaptureError('source_browser_identity_unknown');
  const final = marketUrl(doc.url);
  const finalId = listingId(doc.url);
  const schemaOffers = doc.schemas.flatMap((s) =>
    Array.isArray(s.offers) ? s.offers : s.offers ? [s.offers] : [],
  );
  const identities = new Set([
    ...(/^MLB\d+$/.test(doc.publicListingId || '') ? [doc.publicListingId] : []),
    ...doc.identityIds.filter((x) => /^MLB\d+$/.test(x)),
    ...schemaOffers.map((o) => listingId(o.url)).filter(Boolean),
  ]);
  const direct =
    !final.pathname.includes('/p/') &&
    /\/MLB-?\d+(?:-|\/|$)/i.test(final.pathname) &&
    finalId === id;
  if (!direct && !identities.has(id)) throw new CaptureError('source_browser_identity_unknown');
  if (finalId && finalId !== id) throw new CaptureError('source_browser_identity_unknown');
  if (!doc.title || !doc.prices.length) throw new CaptureError('source_browser_price_ambiguous');
  const restricted = /(?:m[eé]li\+|primeira compra|assinante|cupom|cart[aã]o mercado pago|saldo)/i;
  const options = doc.prices
    .filter((p) => p.kind === 'total' || (doc.prices.length === 1 && !p.kind))
    .filter((p) => p.currency === 'R$' && !restricted.test(p.context ?? doc.priceContext))
    .map((p) => ({
      price: brlCents(p.fraction, p.cents),
      condition:
        p.condition ||
        (/pix/i.test(p.context ?? doc.priceContext) ? 'Pix' : 'Preço à vista anunciado'),
    }))
    .sort((a, b) => a.price - b.price);
  if (!options.length) throw new CaptureError('source_browser_price_ambiguous');
  const { price, condition } = options[0];
  // "De": the state first, the struck-through DOM price as plan B. Only a price above the
  // current one counts; never from history or another source.
  const embedded = fromEmbeddedState(doc.benefits);
  const domOld = doc.prices
    .filter((p) => p.kind === 'old' && p.currency === 'R$')
    .map((p) => brlCents(p.fraction, p.cents))
    .filter((cents) => cents > price)
    .sort((a, b) => a - b)[0];
  const oldPriceCents =
    embedded.oldPriceCents !== null && embedded.oldPriceCents > price
      ? embedded.oldPriceCents
      : (domOld ?? null);
  const couponText =
    embedded.couponText ||
    (doc.couponTexts || [])
      .map((t) => String(t).replace(/\s+/g, ' ').trim())
      .find((t) => t && couponWords.test(t)) ||
    '';
  if (doc.hasVariants && !doc.variationId && !doc.variants.length)
    throw new CaptureError('source_browser_identity_unknown');
  const variant = doc.variationId || doc.variants.join(' / ');
  return {
    marketplace: 'mercadolivre',
    productKey: id,
    variant,
    title: doc.title,
    productUrl: cleanProductUrl(requestedUrl, id),
    imageUrl: /^https:\/\//.test(doc.image) ? doc.image : '',
    priceCents: price,
    oldPriceCents,
    couponText,
    pageCoupon: embedded.pageCoupon,
    available: Boolean(doc.stock && doc.buyEnabled && !doc.stockUnavailable),
    stockStatus: doc.stockUnavailable
      ? 'unavailable'
      : doc.stock && doc.buyEnabled
        ? 'available'
        : 'unknown',
    observedAt: new Date(now).toISOString(),
    source: 'mercadolivre_web',
    priceCondition: condition,
    evidence: {
      url: cleanProductUrl(requestedUrl, id),
      identityVerified: true,
      stockTextObserved: doc.stock,
      stockSignals: doc.stockSignals || [],
      schemaInStock: Boolean(doc.schemaInStock),
      buyEnabled: doc.buyEnabled,
      buyButtonCount: doc.buyButtonCount ?? null,
      variant,
      priceCondition: condition,
    },
  };
}
