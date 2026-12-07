// Leitor de fontes de ofertas: canais públicos do Telegram (prévia web) e categorias do Promobit.
// Só devolve links de loja (Mercado Livre, Amazon, Shopee); a tag de afiliado de terceiros é
// descartada: o produto é lido na página da loja e o link do usuário sai do gerador dele.

const MAX_LINKS = 10;
const TIMEOUT_MS = 15000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const MAX_HOPS = 6;

// Baseado em pega-oferta (MIT): src/lib/telegram-publico.ts
const CHANNEL_NAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

/** "https://t.me/canal", "t.me/s/canal", "@canal" ou "canal" -> "canal". null se não for canal público. */
export function telegramChannel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('@')) return CHANNEL_NAME.test(raw.slice(1)) ? raw.slice(1) : null;
  if (CHANNEL_NAME.test(raw)) return raw;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!/^(www\.)?(t\.me|telegram\.me)$/i.test(url.hostname)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const name = parts[0] === 's' ? parts[1] : parts[0];
  // t.me/+convite e t.me/joinchat/... são grupos privados: não têm prévia pública.
  if (!name || name === 'joinchat' || !CHANNEL_NAME.test(name)) return null;
  return name;
}

// Baseado em pega-oferta (MIT): src/lib/telegram-publico.ts
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const n =
        name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

// Encurtadores que levam a uma das três lojas.
const SHORTENERS = new Set([
  'amzn.to',
  'amzn.com',
  'a.co',
  'link.amazon',
  'meli.la',
  's.shopee.com.br',
  'shope.ee',
  'shp.ee',
]);
const isAmazon = (host) => /(^|\.)amazon\.com\.br$/.test(host);
const isMercadoLivre = (host) => /(^|\.)mercadoli[vb]re\.com(\.br)?$/.test(host);
const isShopee = (host) => /(^|\.)shopee\.com\.br$/.test(host) && host !== 's.shopee.com.br';

function isStoreOrShortener(url) {
  if (!/^https?:\/\//i.test(url)) return false;
  const host = hostOf(url);
  return (
    SHORTENERS.has(host) ||
    isAmazon(host) ||
    isMercadoLivre(host) ||
    isShopee(host) ||
    (host === 'promobit.com.br' && /\/Redirect\/to\/\d+/i.test(url))
  );
}

// URL limpa de produto, sem tag de afiliado nem rastreio. null = ainda não é página de produto.
function cleanProductUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname;
  if (isAmazon(host)) {
    const m = path.match(/\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Z0-9]{10})/i);
    return m ? `https://www.amazon.com.br/dp/${m[1].toUpperCase()}` : null;
  }
  if (isMercadoLivre(host)) {
    if (/^\/(sec|social)\//i.test(path)) return null;
    const catalog = path.match(/^(.*\/p\/MLB\d+)/i);
    if (catalog)
      return `https://${host === 'mercadolivre.com.br' ? 'www.' : ''}${host}${catalog[1]}`;
    const item = path.match(/^\/(MLB-\d+[^/]*)/i);
    if (item && host === 'produto.mercadolivre.com.br') return `https://${host}/${item[1]}`;
    return null;
  }
  if (isShopee(host)) {
    const slug = path.match(/^\/[^/]*-i\.\d+\.\d+/);
    if (slug) return `https://shopee.com.br${slug[0]}`;
    // Onde o link curto s.shopee.com.br pousa: /opaanlp/<loja>/<item>.
    const landing = path.match(/^\/opaanlp\/(\d+)\/(\d+)/);
    if (landing) return `https://shopee.com.br/product/${landing[1]}/${landing[2]}`;
    const prod = path.match(/^\/product\/\d+\/\d+/);
    return prod ? `https://shopee.com.br${prod[0]}` : null;
  }
  return null;
}

// Baseado em pega-oferta (MIT): src/lib/afiliado.ts
// Link de afiliado do ML (meli.la, /sec) de outra pessoa abre a VITRINE dela (/social/<perfil>),
// não o produto. O card "card-featured" diz qual produto o link divulga; sem ele, não chuta.
function featuredMercadoLivre(rawHtml) {
  const html = rawHtml.replace(/\\u002F/gi, '/');
  const start = html.indexOf('"id":"card-featured"');
  if (start < 0) return null;
  const slice = html.slice(start, start + 40000);
  const m =
    slice.match(/"url":"(?:https?:\/\/)?((?:www\.)?mercadolivre\.com\.br\/[^"?#]*\/p\/MLB\d+)/i) ||
    slice.match(/"url":"(?:https?:\/\/)?((?:produto|www)\.mercadolivre\.com\.br\/MLB-\d+[^"?#]*)/i);
  return m ? cleanProductUrl(`https://${m[1]}`) : null;
}

// A página /Redirect/to/<id>/ do Promobit manda para a loja por JavaScript: l = 'https://...'.
function promobitTarget(html) {
  const m = html.match(/\bl\s*=\s*'(https?:\/\/[^']+)'/);
  return m ? decode(m[1]) : null;
}

function metaRefreshTarget(html) {
  const m = html.match(
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"']+)["']/i,
  );
  return m ? decode(m[1]).trim() : null;
}

async function get(url, fetchImpl) {
  const res = await fetchImpl(url, {
    redirect: 'follow',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return res;
}

// { url, error }: url null = não é de uma das 3 lojas; error = status HTTP ou 'network' quando a
// página não pôde ser lida (diferente de "não é loja").
async function resolveDetailed(start, fetchImpl) {
  let current = String(start ?? '').trim();
  const seen = new Set();
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (!isStoreOrShortener(current)) return { url: null };
    const clean = cleanProductUrl(current);
    if (clean) return { url: clean };
    if (seen.has(current)) return { url: null };
    seen.add(current);
    let res, html;
    try {
      res = await get(current, fetchImpl);
      if (res.ok === false) return { url: null, error: res.status };
      html = await res.text();
    } catch {
      return { url: null, error: 'network' };
    }
    const landed = res.url || current;
    if (hostOf(landed) === 'mercadolivre.com.br' && /^\/social\//i.test(new URL(landed).pathname))
      return { url: featuredMercadoLivre(html) };
    const next = landed !== current ? landed : promobitTarget(html) || metaRefreshTarget(html);
    if (!next) return { url: null };
    current = next;
  }
  return { url: null };
}

/** Do link que a fonte entrega ao URL limpo do produto na loja. null = não é de uma das 3 lojas. */
export async function resolveStoreLink(url, { fetchImpl = globalThis.fetch } = {}) {
  return (await resolveDetailed(url, fetchImpl)).url;
}

// Baseado em pega-oferta (MIT): src/lib/telegram-publico.ts
// Posts da prévia, do mais novo para o mais velho, com os links http do texto de cada um.
function telegramPosts(html) {
  const posts = [];
  const blocks = html.split(/<div class="tgme_widget_message_wrap/).slice(1);
  let channel = '';
  for (const block of blocks) {
    const ref = block.match(/data-post="([A-Za-z0-9_]+)\/(\d+)"/);
    if (!ref) continue;
    channel ||= ref[1].toLowerCase();
    if (ref[1].toLowerCase() !== channel) continue;
    const id = Number(ref[2]);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const body =
      block.match(
        /<div class="tgme_widget_message_text js-message_text"[^>]*>([\s\S]*?)<\/div>/,
      )?.[1] || '';
    const links = [...body.matchAll(/\bhref="([^"]*)"/gi)].map((m) => decode(m[1]).trim());
    const date = block.match(/<time[^>]*datetime="([^"]+)"/)?.[1] || '';
    const postedAt = Number.isNaN(Date.parse(date)) ? '' : new Date(date).toISOString();
    posts.push({ id, links, postedAt });
  }
  return posts.sort((a, b) => b.id - a.id);
}

function readTelegram(html) {
  const out = [];
  const seen = new Set();
  for (const post of telegramPosts(html))
    for (const link of post.links) {
      if (out.length >= MAX_LINKS) return out;
      if (!isStoreOrShortener(link) || seen.has(link)) continue;
      seen.add(link);
      out.push({ url: link, postedAt: post.postedAt });
    }
  return out;
}

async function readPromobit(html, fetchImpl) {
  const offers = [];
  const seen = new Set();
  for (const m of html.matchAll(/"offerId":(\d+)/g)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    const published = html.slice(m.index, m.index + 1500).match(/"offerPublished":"([^"]+)"/)?.[1];
    const t = Date.parse(published ?? '');
    offers.push({ id: m[1], time: Number.isNaN(t) ? 0 : t });
  }
  // Mais novas primeiro (sort estável: sem data, vale a ordem da página).
  offers.sort((a, b) => b.time - a.time);
  const out = [];
  const found = new Set();
  let attempts = 0;
  let failures = 0;
  let status = '';
  let blocked = false;
  // Uma consulta por vez: o Promobit bloqueia quem abre muitos links seguidos.
  for (const offer of offers.slice(0, MAX_LINKS)) {
    attempts++;
    const r = await resolveDetailed(
      `https://www.promobit.com.br/Redirect/to/${offer.id}/`,
      fetchImpl,
    );
    if (r.error) {
      failures++;
      status = String(r.error);
      if (r.error === 429) {
        blocked = true;
        break; // recuo simples: a próxima leitura tenta de novo
      }
      continue;
    }
    if (!r.url || found.has(r.url)) continue;
    found.add(r.url);
    out.push({ url: r.url, postedAt: offer.time ? new Date(offer.time).toISOString() : '' });
  }
  if (!out.length && attempts && (blocked || failures === attempts))
    throw new Error(
      `Promobit recusou a leitura (${status === 'network' ? 'sem resposta' : status}).`,
    );
  return out;
}

/** Links de loja da fonte, do mais novo para o mais velho (no máximo 10). Erro de rede lança. */
export async function readSource(source, { fetchImpl = globalThis.fetch } = {}) {
  let url;
  if (source.kind === 'telegram') {
    const channel = telegramChannel(source.address);
    if (!channel) throw new Error('Canal do Telegram inválido.');
    url = `https://t.me/s/${channel}`;
  } else if (source.kind === 'promobit') url = source.address;
  else throw new Error(`Tipo de fonte desconhecido: ${source.kind}`);
  const res = await get(url, fetchImpl);
  if (res.ok === false) throw new Error(`A fonte respondeu HTTP ${res.status}.`);
  const html = await res.text();
  return source.kind === 'telegram' ? readTelegram(html) : readPromobit(html, fetchImpl);
}
