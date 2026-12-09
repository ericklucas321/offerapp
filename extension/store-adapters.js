export const STORE_ADAPTERS = {
  mercadolivre: {
    label: 'Mercado Livre',
    // The store's own discount filter ("Mais de 20% OFF"): it only offers these ranges, so the
    // requested minimum is rounded down. The server already sends a floor below every group's
    // minimum in this store (see Platform.searchPlan).
    search: (q, { minDiscount = 0 } = {}) => {
      const range = [70, 60, 50, 40, 30, 25, 20, 15, 10].find((d) => d <= minDiscount);
      const filter = range ? `_Discount_${range}-100_NoIndex_True` : '';
      return `https://lista.mercadolivre.com.br/${encodeURIComponent(q.replaceAll(' ', '-'))}${filter}`;
    },
  },
  amazon: {
    label: 'Amazon',
    search: (q) => `https://www.amazon.com.br/s?k=${encodeURIComponent(q)}`,
  },
  shopee: {
    label: 'Shopee',
    search: (q) => `https://shopee.com.br/search?keyword=${encodeURIComponent(q)}`,
  },
};

export function findProducts(marketplace) {
  const text = document.body.innerText.slice(0, 4000);
  if (/verifique que voc[eê]|verify you are|captcha|acesso negado|limite de tentativas/i.test(text))
    return {
      error: 'A loja pediu uma verificação. Confira o navegador e valide novamente.',
      code: 'store_verification_required',
    };
  const matches = {
    mercadolivre: /MLB-?\d{6,}|\/p\/MLB\d+/i,
    amazon: /\/(?:dp|gp\/product)\/[A-Z0-9]{10}/i,
    shopee: /-i\.\d+\.\d+|\/product\/\d+\/\d+/,
  };
  const hosts = {
    mercadolivre: /(^|\.)mercadolivre\.com\.br$/,
    amazon: /(^|\.)amazon\.com\.br$/,
    shopee: /(^|\.)shopee\.com\.br$/,
  };
  const urls = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    try {
      const u = new URL(a.href);
      if (
        u.protocol === 'https:' &&
        hosts[marketplace].test(u.hostname) &&
        matches[marketplace].test(u.pathname)
      ) {
        if (marketplace === 'mercadolivre') {
          const fragment = new URLSearchParams(u.hash.slice(1));
          for (const key of ['wid', 'variation', 'variation_id', 'attributes']) {
            const value = u.searchParams.get(key) || fragment.get(key);
            if (value) u.searchParams.set(key, value);
          }
        }
        u.hash = '';
        urls.add(u.href);
      }
    } catch {}
    if (urls.size >= 20) break;
  }
  if (!urls.size) {
    if (/não encontramos resultados|nenhum resultado|não há anúncios|no results for/i.test(text))
      return [];
    return null;
  }
  return [...urls];
}

export function readProduct(marketplace) {
  const fail = (error, code = 'product_read_failed') => ({ error, code });
  const visible = (e) =>
    !!e &&
    e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 &&
    getComputedStyle(e).visibility !== 'hidden' &&
    !e.closest('[hidden],[aria-hidden="true"]');
  const main = document.querySelector('main') || document.body;
  const text = main.innerText;
  if (
    /verifique que voc[eê]|verify you are|acesso negado|limite de tentativas/i.test(
      text.slice(0, 2000),
    )
  )
    return fail('A loja pediu verificação. Confira o navegador.', 'store_verification_required');
  const selectors =
    marketplace === 'amazon'
      ? {
          title: '#productTitle',
          price:
            '#corePrice_feature_div .a-price:not(.a-text-price) .a-offscreen, #corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen',
          image: '#landingImage',
          stock: '#availability',
          buy: '#add-to-cart-button, #buy-now-button',
          variant: '#variation_size_name .selection, #variation_color_name .selection',
          // The struck "De:" price of the price block (data-a-strike also excludes unit prices).
          oldPrice:
            '#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen, #corePriceDisplay_desktop_feature_div .a-text-price[data-a-strike="true"] .a-offscreen, #corePrice_feature_div .a-text-price[data-a-strike="true"] .a-offscreen',
          coupon: '#promoPriceBlockMessage_feature_div, #couponBadge, #couponsInBuybox_feature_div',
        }
      : {
          title: 'h1',
          price: '[data-testid="product-price"]',
          image: '[data-testid="product-image"] img',
          stock: '[data-testid="product-stock"]',
          buy: 'button[data-testid="add-to-cart"]',
          variant: '[data-testid="selected-variation"]',
        };
  const products = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if ([value['@type']].flat().includes('Product')) products.push(value);
    if (value['@graph']) visit(value['@graph']);
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]'))
    try {
      visit(JSON.parse(script.textContent));
    } catch {}
  const identity = (url) => {
    try {
      const path = new URL(url, location.href).pathname;
      return marketplace === 'amazon'
        ? path.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase()
        : path
            .match(/(?:-i\.|\/product\/)(\d+)[./](\d+)/)
            ?.slice(1)
            .join('.');
    } catch {
      return null;
    }
  };
  const candidate = products.length === 1 ? products[0] : null;
  const schemaUrls = [
    candidate?.url,
    candidate?.['@id'],
    ...[candidate?.offers].flat().map((o) => o?.url),
  ].filter(Boolean);
  const schema = schemaUrls.some(
    (url) => identity(url) && identity(url) === identity(location.href),
  )
    ? candidate
    : null;
  const schemaOffers = [schema?.offers].flat().filter(Boolean);
  const offer = schemaOffers.length === 1 ? schemaOffers[0] : null;
  if (
    offer &&
    (offer['@type'] === 'AggregateOffer' ||
      offer.lowPrice !== undefined ||
      offer.highPrice !== undefined)
  )
    return fail(
      'O produto tem uma faixa de preços. Selecione uma variante antes de validar.',
      'source_browser_price_ambiguous',
    );
  const title = document.querySelector(selectors.title)?.textContent.trim() || schema?.name;
  const priceText = document.querySelector(selectors.price)?.textContent || '';
  if (/cupom|primeira compra|assinante|cart[aã]o|m[eé]li\+/i.test(priceText))
    return fail(
      'Preço condicionado a benefício não confirmado. Confira a oferta.',
      'source_browser_price_ambiguous',
    );
  const match = priceText.match(/R\$\s*([\d.]+),(\d{2})/);
  const schemaCents = offer?.priceCurrency === 'BRL' ? Math.round(Number(offer.price) * 100) : null;
  const domCents = match ? Number(match[1].replaceAll('.', '')) * 100 + Number(match[2]) : null;
  if (
    !title ||
    !(domCents || schemaCents) ||
    (domCents && schemaCents && domCents !== schemaCents) ||
    /\d+,\d{2}\s*[-–]/.test(priceText)
  )
    return fail(
      'Preço ou variante não confirmados. Esta loja precisa de ajuste na leitura.',
      'source_browser_price_ambiguous',
    );
  const stockText = document.querySelector(selectors.stock)?.textContent || '';
  const buy =
    document.querySelector(selectors.buy) ||
    [...main.querySelectorAll('button')].find(
      (b) => visible(b) && /comprar agora|adicionar ao carrinho/i.test(b.textContent),
    );
  const unavailable =
    /indispon[ií]vel|sem estoque|out of stock/i.test(stockText) ||
    /OutOfStock|Discontinued|SoldOut/.test(offer?.availability || '');
  const stockStatus = unavailable
    ? 'unavailable'
    : (/em estoque|dispon[ií]vel/i.test(stockText) || /InStock$/.test(offer?.availability || '')) &&
        visible(buy) &&
        !buy.disabled
      ? 'available'
      : 'unknown';
  const variant = [...document.querySelectorAll(selectors.variant)]
    .map((e) => e.textContent.trim())
    .join(' / ');
  if (marketplace === 'shopee' && /selecionar varia[cç][aã]o/i.test(text))
    return fail('Selecione uma variante antes de validar.', 'source_browser_identity_unknown');
  const img = document.querySelector(selectors.image);
  const schemaImage =
    typeof schema?.image === 'string'
      ? schema.image
      : Array.isArray(schema?.image)
        ? schema.image[0]
        : '';
  const priceCents = domCents || schemaCents;
  const moneyCents = (text) => {
    const m = String(text ?? '')
      .trim()
      .match(/^(?:de:?\s*)?R\$\s*(\d{1,3}(?:\.\d{3})*|\d+),(\d{2})$/i);
    return m ? Number(m[1].replaceAll('.', '')) * 100 + Number(m[2]) : null;
  };
  // The page is the only source: the struck price counts only when it is a single value above
  // the current one. Shopee has no stable class names, so it looks for a line-through amount
  // beside the price (nearest ancestor that holds one).
  const struck = new Set();
  if (marketplace === 'amazon')
    for (const e of document.querySelectorAll(selectors.oldPrice))
      struck.add(moneyCents(e.textContent));
  else {
    let scope = document.querySelector(selectors.price);
    for (let i = 0; i < 3 && scope?.parentElement && !struck.size; i++) {
      scope = scope.parentElement;
      for (const e of scope.querySelectorAll('*'))
        if (
          moneyCents(e.textContent) !== null &&
          visible(e) &&
          (/line-through/.test(getComputedStyle(e).textDecorationLine || '') ||
            e.closest('del,s,strike'))
        )
          struck.add(moneyCents(e.textContent));
    }
  }
  const [struckCents] = struck.size === 1 ? struck : [null];
  const oldPriceCents = struckCents > priceCents ? struckCents : null;
  // Coupon lines the page shows (nothing is clicked or applied). Conditional coupons (first
  // purchase, app, card, minimum spend) are kept with their condition; they are never presented
  // as an unconditional discount.
  const couponLine =
    marketplace === 'amazon'
      ? /\d/
      : /(?:cupom|voucher|desconto\s+de).*(?:R\$\s*[\d.,]+|\d+\s*%)\s*(?:de\s+)?off|(?:cupom|voucher|desconto)\s+de\s+R\$\s*[\d.,]+/i;
  const couponWord = /cupom|\boff\b/i;
  let couponRoots = [];
  if (marketplace === 'amazon') couponRoots = [...document.querySelectorAll(selectors.coupon)];
  else {
    let scope = document.querySelector(selectors.price);
    for (let i = 0; i < 2 && scope?.parentElement; i++) scope = scope.parentElement;
    if (scope) couponRoots = [scope];
  }
  const couponLines = [];
  for (const root of couponRoots)
    if (visible(root))
      for (const raw of String(root.innerText || '').split(/\n+/)) {
        const line = raw
          .replace(/fa[cç]a login para resgatar\.?/gi, '')
          .replace(/ver itens participantes/gi, '')
          .replace(/\|?\s*termos\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (
          line.length < 140 &&
          couponWord.test(line) &&
          couponLine.test(line) &&
          !couponLines.includes(line)
        )
          couponLines.push(line);
      }
  const amount = (t) => {
    const m = t.match(/R\$\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?/);
    return m ? Number(m[1].replaceAll('.', '') + '.' + (m[2] || '0')) : null;
  };
  const minimumRe =
    /(?:em\s+pedidos?(?:\s+de)?|compras?\s+(?:acima\s+)?de|acima\s+de|a\s+partir\s+de|pedido\s+m[ií]n\.?|m[ií]n\.?|m[ií]nimo\s+de)\s*R\$\s*(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\+?/i;
  const eligibilityOf = (line) => {
    if (/primeira\s+compra|1[ºo]\s+pedido|novo\s+usu[aá]rio|novos\s+clientes/i.test(line))
      return 'primeira compra';
    const card = line.match(/cart[aã]o\s+([^.]+?)\s*\./i);
    if (/cart[aã]o/i.test(line)) return card ? 'cartão ' + card[1] : 'cartão';
    if (/\bprime\b/i.test(line)) return 'Prime';
    if (/\bapp\b/i.test(line)) return 'app';
    return null;
  };
  const parseCoupon = (line) => {
    const minimum = line.match(minimumRe)?.[0];
    // Two amounts and no recognized minimum: the second one is probably an unread condition.
    if (!minimum && (line.match(/R\$/g) || []).length >= 2) return null;
    const rest = minimum ? line.replace(minimum, ' ') : line;
    const percent = rest.match(/(\d{1,3}(?:,\d+)?)\s*%/);
    const fixed = amount(rest);
    if (!percent && fixed === null) return null;
    return {
      label: line,
      mode: percent ? 'percent' : 'fixed',
      value: percent ? Number(percent[1].replace(',', '.')) : fixed,
      cap: amount(rest.match(/at[eé]\s+R\$[^%]*$/i)?.[0] || ''),
      baseCents: priceCents,
      eligibility: eligibilityOf(line),
      minimumCents: minimum ? Math.round(amount(minimum) * 100) : null,
    };
  };
  // An already-applied coupon is in the page price: never subtract it again. A coupon whose
  // minimum spend is above the price does not apply. Unconditional coupons win over conditional.
  const candidates = couponLines
    .filter((line) => !/aplicad[oa]\b/i.test(line))
    .map(parseCoupon)
    .filter((c) => c && (c.minimumCents === null || priceCents >= c.minimumCents));
  // Shopee: the coupon markup was never captured (the fixtures are reconstructed), so no
  // structured coupon is published until a real logged-in recapture confirms it (Task 3 report).
  const pageCoupon =
    marketplace === 'amazon'
      ? (candidates.find((c) => !c.eligibility) ?? candidates[0] ?? null)
      : null;
  return {
    title,
    priceCents,
    oldPriceCents,
    couponText: couponLines.join(' · '),
    pageCoupon,
    imageUrl: img?.src || schemaImage || '',
    productUrl: location.href,
    variant,
    stockStatus,
    priceCondition: /pix/i.test(priceText) ? 'Pix' : 'Preço à vista anunciado',
    observedAt: new Date().toISOString(),
  };
}

export function clickAffiliate(marketplace) {
  const loggedOut = [...document.querySelectorAll('a[href]')].some(
    (a) =>
      /\/lgz\/login|\/jms\/[a-z]+\/lgz|\/login(?:[/?]|$)/i.test(a.href) &&
      /^(entre|entrar|fa[cç]a login)$/i.test(a.textContent.trim()),
  );
  const visible = (e) =>
    !!e &&
    e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 &&
    getComputedStyle(e).visibility !== 'hidden' &&
    !e.closest('[hidden],[aria-hidden="true"]');
  const containers = {
    mercadolivre: '[class*="affiliate"], [id*="affiliate"], [data-testid*="affiliate"]',
    amazon: '#amzn-ss-wrap, #amzn-ss',
    shopee: '[class*="affiliate"], [data-testid*="affiliate"]',
  };
  const root =
    (marketplace === 'mercadolivre' &&
      [...document.querySelectorAll('.toolbar')].find(
        (e) => visible(e) && /^Afiliados$/i.test(e.querySelector('h4')?.textContent.trim() || ''),
      )) ||
    document.querySelector(containers[marketplace]);
  if (!visible(root))
    return loggedOut
      ? {
          error: 'Você não está logado na loja. Entre na sua conta de afiliado no navegador.',
          code: 'store_login_required',
        }
      : {
          error: 'A ferramenta afiliada não está visível. Confira a conta da loja.',
          code: 'affiliate_tool_missing',
        };
  const candidates = [...root.querySelectorAll('button,a,[role="button"]')].filter(visible);
  const button = candidates.find(
    (e) =>
      /^(gerar link|obter link|criar link|texto|link personalizado)$/i.test(e.textContent.trim()) ||
      (root && /gerar link|obter link|compartilhar/i.test(e.textContent)),
  );
  if (!button)
    return {
      error:
        'Gerador afiliado não encontrado. Entre na sua conta afiliada e abra a ferramenta da loja.',
      code: 'affiliate_tool_missing',
    };
  button.click();
  return true;
}

export function closeAffiliate(marketplace) {
  if (marketplace !== 'mercadolivre') return true;
  const visible = (e) =>
    !!e &&
    e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 &&
    getComputedStyle(e).visibility !== 'hidden' &&
    !e.closest('[hidden],[aria-hidden="true"]');
  const popover = [...document.querySelectorAll('[data-tippy-root]')].find(
    (e) => visible(e) && /Gerar link\s*\/\s*ID de produto/i.test(e.innerText),
  );
  const close =
    popover &&
    [...popover.querySelectorAll('button')].find(
      (e) => visible(e) && /^close$/i.test(e.getAttribute('aria-label') || e.textContent.trim()),
    );
  if (!close)
    return {
      error: 'Não foi possível reabrir o gerador afiliado. Confira a aba da loja.',
      code: 'affiliate_link_timeout',
    };
  close.click();
  return true;
}

export function readAffiliate(marketplace, waiting = false) {
  const visible = (e) =>
    !!e &&
    e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 &&
    getComputedStyle(e).visibility !== 'hidden' &&
    !e.closest('[hidden],[aria-hidden="true"]');
  const patterns = {
    mercadolivre: /https:\/\/meli\.la\/[A-Za-z0-9_-]+/,
    amazon:
      /https:\/\/(?:amzn\.to\/[A-Za-z0-9]+|(?:www\.)?amazon\.com\.br\/[^\s"<>]*[?&]tag=[^\s"<>]+)/,
    shopee: /https:\/\/(?:s\.shopee\.com\.br|shope\.ee)\/[A-Za-z0-9_-]+/,
  };
  const scopes = {
    mercadolivre: '[class*="affiliate"], [id*="affiliate"], [data-testid*="affiliate"]',
    amazon: '#amzn-ss-wrap, #amzn-ss',
    shopee: '[class*="affiliate"], [data-testid*="affiliate"]',
  };
  const roots = [...document.querySelectorAll(scopes[marketplace])].filter(visible);
  if (marketplace === 'mercadolivre')
    roots.push(
      ...[...document.querySelectorAll('[data-tippy-root]')].filter(
        (e) => visible(e) && /Gerar link\s*\/\s*ID de produto/i.test(e.innerText),
      ),
    );
  for (const dialog of document.querySelectorAll('[role="dialog"],dialog'))
    if (
      visible(dialog) &&
      /afiliad|sitestripe|gerar link|obter link|link personalizado/i.test(dialog.innerText || '')
    )
      roots.push(dialog);
  for (const root of roots)
    for (const e of root.querySelectorAll('input,textarea')) {
      if (!visible(e)) continue;
      const match = (e.value || e.innerText || '').match(patterns[marketplace]);
      if (match) return match[0];
    }
  if (waiting) return null;
  return {
    error: 'O gerador não apresentou um link afiliado verificável. Confira a loja no navegador.',
    code: 'affiliate_link_timeout',
  };
}
