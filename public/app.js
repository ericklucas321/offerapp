const $ = (id) => document.getElementById(id);
const names = { mercadolivre: 'Mercado Livre', amazon: 'Amazon', shopee: 'Shopee' };
const labels = {
  queued: 'Agendado',
  sending: 'Enviando',
  sent: 'Enviado',
  cancelled: 'Cancelado',
  failed: 'Falha',
  uncertain: 'Conferir resultado',
};
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const safeUrl = (v) => {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' ? esc(u.href) : '';
  } catch {
    return '';
  }
};
const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = (v) => currency.format(v / 100);
const date = (v) =>
  v
    ? new Date(v).toLocaleString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';
const time = (v) =>
  `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
const minutes = (v) => {
  const [h, m] = v.split(':').map(Number);
  return h * 60 + m;
};
const linkLabels = {
  waiting: 'Aguardando',
  queued: 'Na fila',
  sent: 'Enviado',
  blocked: 'Não será enviado',
};
let section = 'operation',
  view = {},
  settingsTab = 'connections',
  settingsRendered = false,
  deliveryFilter = 'active',
  deliveryCursor = null,
  auditFilter = 'all',
  auditCursor = null,
  polling = false,
  refreshPromise = null,
  timer,
  extensionId,
  pairingUntil = 0,
  toastTimer;
const deliveryCursors = [],
  auditCursors = [];
function toast(message, bad = false) {
  clearTimeout(toastTimer);
  $('toastText').textContent = message;
  $('toast').classList.toggle('error', bad);
  $('toast').hidden = false;
  if (!bad) toastTimer = setTimeout(() => ($('toast').hidden = true), 6500);
}
async function api(path, data, method = data === undefined ? 'GET' : 'POST', timeoutMs = 12000) {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const body = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(body.message || 'Não foi possível concluir a operação.'), {
      code: body.error,
    });
  return body;
}
// Shopee affiliate API card: the secret is never shown; the panel only knows "configurado".
function showShopeeApi(status) {
  const badge = $('shopeeApiStatus');
  if (!badge) return;
  badge.textContent = status.configured ? 'configurado' : 'não configurado';
  badge.className = 'badge' + (status.configured ? '' : ' neutral');
  const form = $('shopeeApiForm');
  form.elements.appId.value = status.appId || '';
  form.elements.secret.value = '';
  form.elements.secret.placeholder = status.configured
    ? 'configurado — deixe em branco para manter'
    : 'Cole o Secret da Shopee';
  form.elements.secret.required = !status.configured;
  $('shopeeApiRemove').hidden = !status.configured && !status.appId;
  $('shopeeApiTest').disabled = !status.configured;
}
function shopeeApiMessage(text, bad = false) {
  const p = $('shopeeApiResult');
  p.textContent = text;
  p.hidden = !text;
  p.className = bad ? 'inline-error' : 'muted';
}
async function loadShopeeApi() {
  const form = $('shopeeApiForm');
  if (!form) return;
  try {
    showShopeeApi(await api('/api/settings/shopee-api'));
  } catch (e) {
    $('shopeeApiStatus').textContent = 'indisponível';
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const r = await api('/api/settings/shopee-api', {
        appId: form.elements.appId.value,
        secret: form.elements.secret.value,
      });
      showShopeeApi(r);
      shopeeApiMessage('');
      toast('Credenciais da Shopee salvas.');
    });
  };
  $('shopeeApiTest').onclick = (e) =>
    act(e.currentTarget, async () => {
      shopeeApiMessage('');
      try {
        const r = await api('/api/settings/shopee-api/test', {}, 'POST', 20000);
        if (!r.ok) throw new Error(r.message);
        shopeeApiMessage('Link gerado: ' + r.link);
      } catch (err) {
        shopeeApiMessage(err.message, true);
      }
    });
  $('shopeeApiRemove').onclick = (e) =>
    act(e.currentTarget, async () => {
      showShopeeApi(await api('/api/settings/shopee-api', undefined, 'DELETE'));
      shopeeApiMessage('');
      toast('Credenciais da Shopee removidas.');
    });
}
async function act(button, fn) {
  if (button.disabled || button.hasAttribute('aria-busy')) return;
  const originalText = button.textContent;
  const busyText =
    button.dataset.busy ||
    {
      pairExtension: 'Conectando extensão…',
      connectWa: 'Conectando WhatsApp…',
      loadGroups: 'Carregando grupos…',
      operationButton: 'Atualizando operação…',
    }[button.id] ||
    (button.type === 'submit' ? 'Salvando…' : 'Processando…');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = busyText;
  try {
    await fn();
  } catch (error) {
    toast(error.message || 'Confira a conexão com o Offer.', true);
  } finally {
    button.removeAttribute('aria-busy');
    if (button.textContent === busyText) button.textContent = originalText;
    button.disabled = button.dataset.saved === 'true';
    syncActionStates();
  }
}
function actionState(button, text, disabled = false) {
  if (!button || button.hasAttribute('aria-busy')) return;
  button.textContent = text;
  button.disabled = disabled;
}
function syncActionStates() {
  actionState($('operationButton'), view.platform?.operationActive ? 'Pausar' : 'Iniciar');
  $('operationButton').classList.toggle('secondary', !!view.platform?.operationActive);
  if (section === 'deliveries') {
    actionState($('deliveryPrevious'), '← Anterior', deliveryCursors.length === 0);
    actionState($('deliveryNext'), 'Próxima →', !view.pagination?.nextCursor);
  }
  if (section === 'settings' && settingsTab === 'connections') updateConnectionStatus();
}
function markSaved(form, label) {
  const button = form.querySelector('button[type=submit]');
  button.dataset.saved = 'true';
  button.textContent = label;
  button.disabled = true;
}
function bindSaveFeedback(form, label) {
  const changed = () => {
    const button = form.querySelector('button[type=submit]');
    if (button.dataset.saved !== 'true') return;
    delete button.dataset.saved;
    if (!button.hasAttribute('aria-busy')) actionState(button, label);
  };
  form.addEventListener('input', changed);
  form.addEventListener('change', changed);
}
function showDialog(id) {
  if (!$(id).open) $(id).showModal();
}
function groups() {
  return (view.platform?.groups || []).filter((g) => g.enabled);
}
function groupNames(ids) {
  return ids.map((id) => groups().find((g) => g.id === id)?.name || id).join(', ');
}
function empty(title, description, action = '') {
  return `<div class="empty-state"><strong>${esc(title)}</strong><p>${esc(description)}</p>${action}</div>`;
}
function setupStep() {
  const p = view.platform || {};
  if (!p.bridgeConnected) return ['Conecte a extensão para buscar e ler produtos.', 'connections'];
  if (!p.connections?.some((c) => c.state === 'ready'))
    return ['Valide uma loja com um produto real da sua conta afiliada.', 'connections'];
  if (view.whatsapp?.state !== 'connected' || !groups().length)
    return ['Conecte o WhatsApp e habilite seus grupos.', 'groups'];
  if (!groups().some((g) => g.niches?.length) && !(p.topics || []).some((t) => t.enabled))
    return ['Escolha os nichos de cada grupo ou cadastre termos extras de busca.', 'groups'];
  return null;
}
function header() {
  const p = view.platform || {};
  const wa = view.whatsapp?.state === 'connected';
  $('operationStatus').textContent = p.operationActive ? 'Operação ativa' : 'Operação pausada';
  $('connectionDetail').textContent =
    `${wa ? 'WhatsApp conectado' : 'WhatsApp desconectado'} · ${groups().length} grupo(s) habilitado(s) · ${p.bridgeConnected ? 'Navegador conectado' : 'Navegador não conectado'}`;
  syncActionStates();
}
function renderOperation() {
  const p = view.platform || {};
  $('operationState').textContent = p.operationActive ? 'Ativa' : 'Pausada';
  $('operationDetail').textContent = p.operationActive
    ? p.searchBlockedReason
      ? `Busca impedida · ${p.searchBlockedReason}`
      : !p.bridgeConnected
        ? 'Aguardando o navegador conectado'
        : `Próxima busca ${date(p.nextSearchAt)} · ${p.pendingJobs} leitura(s) pendente(s)`
    : 'Sem novas buscas, leituras ou envios';
  $('queueCount').textContent = view.queue?.queued || 0;
  $('sentToday').textContent = view.daily?.sent || 0;
  $('searchDescription').textContent = p.lastSearchError
    ? `Última leitura falhou: ${p.lastSearchError}`
    : '';
  const step = setupStep();
  $('setupGuide').hidden = !step;
  if (step)
    $('setupGuide').innerHTML =
      `<div><strong>Vamos preparar sua operação?</strong><p>${esc(step[0])}</p></div><button class="secondary small" data-go-settings="${step[1]}">Continuar configuração →</button>`;
  const select = $('linkForm').elements.topicId,
    chosen = select.value,
    topics = (p.topics || []).filter((t) => t.enabled);
  select.innerHTML = topics.length
    ? topics.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')
    : '<option value="">Cadastre termos extras ativos primeiro</option>';
  if (topics.some((t) => String(t.id) === chosen)) select.value = chosen;
  const links = view.links || [];
  $('linkRows').innerHTML = links.length
    ? links
        .map(
          (l) =>
            `<article class="delivery-row"><div><strong>${esc(l.title || l.productUrl)}</strong><small>${esc(names[l.marketplace])} · ${esc(l.topic)}</small></div><div>${date(l.createdAt)}<small>Adicionado</small></div><div><span class="badge ${badge(l.state, ['blocked'], ['sent'])}">${esc(linkLabels[l.state])}</span><small>${esc(l.detail)}</small></div><div class="actions">${safeUrl(l.productUrl) ? `<a href="${safeUrl(l.productUrl)}" target="_blank" rel="noopener">Abrir ↗</a>` : ''}</div></article>`,
        )
        .join('')
    : empty(
        'Nenhum link adicionado.',
        'Os produtos encontrados pela busca seguem direto para a fila quando cumprem as regras.',
      );
}
async function navigate(next) {
  section = next;
  document
    .querySelectorAll('[data-section]')
    .forEach((b) => b.setAttribute('aria-current', b.dataset.section === next ? 'page' : 'false'));
  for (const s of ['operation', 'deliveries', 'audit', 'settings'])
    $(s + 'View').hidden = s !== next;
  if (next === 'settings') settingsRendered = false;
  window.scrollTo(0, 0);
  await refresh();
  schedule();
}
async function refresh(force = false) {
  if (document.hidden) return;
  if (polling) {
    if (force) {
      await refreshPromise;
      return refresh(true);
    }
    return;
  }
  polling = true;
  let finishRefresh;
  refreshPromise = new Promise((resolve) => (finishRefresh = resolve));
  const current = section;
  try {
    const query = new URLSearchParams({ section: current });
    if (current === 'audit') {
      query.set('filter', auditFilter);
      if (auditCursor) query.set('before', auditCursor);
    }
    if (current === 'deliveries') {
      query.set('filter', deliveryFilter);
      query.set('group', $('deliveryGroup').value || 'all');
      if (deliveryCursor) query.set('before', deliveryCursor);
    }
    const result = await api(`/api/view?${query}`);
    if (current !== section) return;
    view = result;
    header();
    if (current === 'operation') renderOperation();
    if (current === 'deliveries') renderDeliveries();
    if (current === 'audit') renderAudit();
    if (current === 'settings' && !settingsRendered) {
      renderSettings();
      settingsRendered = true;
    }
    if (current === 'settings' && settingsTab === 'connections') updateConnectionStatus();
  } catch (error) {
    $('operationStatus').textContent = 'Offer indisponível';
    toast(
      error.message === 'Failed to fetch'
        ? 'Não foi possível conectar ao Offer. Confira se o aplicativo está aberto.'
        : error.message,
      true,
    );
  } finally {
    polling = false;
    finishRefresh();
    if (current !== section) queueMicrotask(() => refresh());
  }
}
function schedule() {
  clearTimeout(timer);
  if (!document.hidden)
    timer = setTimeout(
      async () => {
        await refresh();
        schedule();
      },
      section === 'settings' && view.whatsapp?.state === 'qr' ? 3000 : 10000,
    );
}
function renderDeliveries() {
  const chosen = $('deliveryGroup').value;
  $('deliveryGroup').innerHTML =
    '<option value="all">Todos os grupos</option>' +
    (view.platform?.groups || [])
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
      .join('');
  $('deliveryGroup').value = chosen;
  const states = {
    active: ['queued', 'sending'],
    attention: ['failed', 'uncertain'],
    history: ['sent', 'cancelled'],
  };
  const rows = (view.deliveries || []).filter(
    (d) =>
      states[deliveryFilter].includes(d.state) && (chosen === 'all' || d.destination === chosen),
  );
  $('deliveryRows').innerHTML = rows.length
    ? rows
        .map(
          (d) =>
            `<article class="delivery-row"><div><strong>${esc(d.title)}</strong><small>${esc((view.platform?.groups || []).find((g) => g.id === d.destination)?.name || d.destination)}</small></div><div>${date(d.sent_at || d.next_attempt_at)}<small>Horário de Brasília</small></div><div><span class="badge ${badge(d.state, ['failed', 'uncertain'], ['sent'])}">${esc(labels[d.state])}</span><small>${esc(d.last_error || '')}</small></div><div class="actions"><button class="secondary small" data-delivery-message="${d.id}">Mensagem</button>${['queued', 'failed'].includes(d.state) ? `<button class="text-button" data-cancel="${d.id}">Cancelar</button>` : ''}${d.state === 'uncertain' ? `<button class="secondary small" data-retry="${d.id}">Conferir resultado</button>` : ''}</div></article>`,
        )
        .join('')
    : empty(
        deliveryFilter === 'active' ? 'Sua fila está em dia.' : 'Nenhum registro aqui.',
        deliveryFilter === 'active'
          ? 'Os envios agendados pela operação aparecerão aqui, organizados por grupo.'
          : 'Os resultados desta categoria aparecerão aqui.',
      );
  $('deliveryPageInfo').textContent =
    `${rows.length} envio(s) nesta página · ${view.pagination?.total || 0} no total`;
  $('deliveryPrevious').disabled = deliveryCursors.length === 0;
  $('deliveryNext').disabled = !view.pagination?.nextCursor;
}
const decisionLabels = {
  offer: 'Oferta',
  discarded: 'Descartado',
  failed: 'Falha na leitura',
  search: 'Busca',
  refresh: 'Releitura antes do envio',
  validate: 'Teste de conexão',
};
const outcomeLabels = {
  sent: 'Enviado',
  queued: 'Na fila',
  waiting: 'Aguardando vez',
  blocked: 'Não será enviado',
};
const stockLabels = {
  available: 'Em estoque',
  unavailable: 'Indisponível',
  unknown: 'Estoque não confirmado',
};
function diagnosticsText(d) {
  if (!d || !Object.keys(d).length || d.rebuilt) return '';
  const parts = [];
  if (Array.isArray(d.stockSignals))
    parts.push(`sinais de estoque: ${d.stockSignals.join(', ') || 'nenhum'}`);
  if ('schemaInStock' in d)
    parts.push(`dados estruturados: ${d.schemaInStock ? 'InStock' : 'não'}`);
  if ('buyButtonCount' in d && d.buyButtonCount !== null)
    parts.push(`botões "Comprar agora": ${d.buyButtonCount}`);
  if ('buyEnabled' in d) parts.push(`compra habilitada: ${d.buyEnabled ? 'sim' : 'não'}`);
  const failed = Array.isArray(d.steps) ? d.steps.find((s) => !s.ok) : null;
  if (failed)
    parts.push(
      `parou em: ${stepLabels[failed.name] || failed.name} (${Math.round(failed.ms / 1000)} s)`,
    );
  if (d.code) parts.push(`código: ${d.code}`);
  return parts.join(' · ');
}
const stepLabels = {
  open_page: 'abrir página',
  read_search: 'ler busca',
  read_product: 'ler produto',
  open_affiliate: 'abrir gerador afiliado',
  read_affiliate: 'ler link afiliado',
  save_result: 'salvar resultado',
};
function renderAudit() {
  document
    .querySelectorAll('[data-audit-filter]')
    .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.auditFilter === auditFilter)));
  const c = view.counts || {};
  $('auditCounts').textContent =
    `${c.offer || 0} ofertas · ${c.discarded || 0} descartados · ${c.failed || 0} falhas · ${c.search || 0} buscas`;
  const reads = view.reads || [];
  $('auditRows').innerHTML = reads.length
    ? reads
        .map((r) => {
          const outcome = r.outcome?.state in outcomeLabels ? r.outcome : null;
          const diag = diagnosticsText(r.diagnostics);
          const title =
            r.kind === 'search' ? `Busca: ${r.title}` : r.title || r.productKey || r.productUrl;
          return `<article class="delivery-row audit-row"><div><strong>${safeUrl(r.productUrl) ? `<a href="${safeUrl(r.productUrl)}" target="_blank" rel="noopener">${esc(title)}</a>` : esc(title)}</strong><small>${esc(names[r.marketplace] || r.marketplace)}${r.topic ? ' · ' + esc(r.topic) : ''}${r.productKey ? ' · ' + esc(r.productKey) : ''}</small>${r.affiliateUrl ? `<small>Link afiliado: ${esc(r.affiliateUrl)}</small>` : ''}</div><div>${r.priceCents == null ? '—' : money(r.priceCents)}<small>${esc(r.priceCondition || '')}${r.stockStatus ? ' · ' + esc(stockLabels[r.stockStatus] || r.stockStatus) : ''}</small><small>${date(r.recordedAt)}</small></div><div><span class="badge ${badge(r.decision, ['failed', 'discarded'], ['offer'])}">${esc(decisionLabels[r.decision] || r.decision)}</span><small>${esc(r.reason)}</small>${diag ? `<small class="muted">${esc(diag)}</small>` : ''}</div><div>${outcome ? `<span class="badge ${badge(outcome.state, ['blocked'], ['sent'])}">${esc(outcomeLabels[outcome.state])}</span><small>${esc(outcome.detail)}${outcome.sentAt ? ' · ' + date(outcome.sentAt) : ''}</small>` : ''}</div></article>`;
        })
        .join('')
    : empty(
        'Nenhuma leitura neste filtro.',
        'As leituras feitas pelo navegador aparecerão aqui com a decisão e o motivo.',
      );
  $('auditPageInfo').textContent = `${reads.length} registro(s) nesta página`;
  $('auditPrevious').disabled = auditCursors.length === 0;
  $('auditNext').disabled = !view.pagination?.nextCursor;
}
function badge(state, errors, ok) {
  return errors.includes(state) ? 'error' : ok.includes(state) ? '' : 'neutral';
}
function groupChecks(name) {
  return (
    groups()
      .map(
        (g) =>
          `<label class="check"><input type="checkbox" name="${name}" value="${esc(g.id)}">${esc(g.name)}</label>`,
      )
      .join('') || '<p>Configure um grupo para escolher os destinos.</p>'
  );
}
let dbPath = null;
function showDbPath() {
  if (dbPath) $('dbPath').textContent = dbPath;
  else
    api('/api/health')
      .then((h) => {
        dbPath = h.dataDir || '';
        if ($('dbPath')) $('dbPath').textContent = dbPath;
      })
      .catch(() => {});
}
function updateConnectionStatus() {
  if ($('dbPath')) showDbPath();
  const p = view.platform || {};
  if ($('pairExtension')) $('pairExtension').dataset.connected = String(!!p.bridgeConnected);
  if ($('connectWa'))
    $('connectWa').dataset.connected = String(view.whatsapp?.state === 'connected');
  if (p.bridgeConnected) pairingUntil = 0;
  const pairing = pairingUntil > Date.now();
  actionState(
    $('pairExtension'),
    p.bridgeConnected
      ? 'Extensão conectada'
      : pairing
        ? 'Conectando extensão…'
        : 'Conectar extensão',
    !!p.bridgeConnected || pairing,
  );
  if ($('bridgeHelp'))
    $('bridgeHelp').textContent = p.bridgeConnected
      ? 'A extensão está conectada a este painel. Valide as contas das lojas abaixo para começar.'
      : 'Use o navegador onde suas contas afiliadas já estão conectadas. Instale a extensão e conecte-a a este painel.';
  if ($('bridgeStatus')) {
    $('bridgeStatus').className = p.bridgeConnected ? 'badge' : 'badge neutral';
    $('bridgeStatus').textContent = p.bridgeConnected
      ? 'Navegador conectado'
      : pairing
        ? 'Aguardando confirmação da extensão'
        : 'Navegador não conectado';
  }
  const waState = view.whatsapp?.state;
  actionState(
    $('connectWa'),
    waState === 'connected'
      ? 'WhatsApp conectado'
      : waState === 'qr'
        ? 'Aguardando leitura do QR'
        : waState === 'connecting'
          ? 'Conectando WhatsApp…'
          : 'Conectar WhatsApp',
    ['connected', 'qr', 'connecting'].includes(waState),
  );
  if ($('waStatus'))
    $('waStatus').textContent =
      view.whatsapp?.state === 'connected'
        ? 'WhatsApp conectado'
        : view.whatsapp?.state === 'qr'
          ? 'Escaneie o QR com o WhatsApp'
          : waState === 'connecting'
            ? 'Aguarde a conexão com o WhatsApp'
            : 'Conecte o WhatsApp para carregar os grupos';
  if ($('waQr')) {
    $('waQr').hidden = !view.whatsapp?.qrDataUrl;
    if (view.whatsapp?.qrDataUrl) $('waQr').src = view.whatsapp.qrDataUrl;
    else $('waQr').removeAttribute('src');
  }
  if ($('waDiagnostic'))
    $('waDiagnostic').textContent = view.whatsapp?.errorMessage || view.whatsapp?.lastError || '';
  for (const connection of p.connections || []) {
    const badge = $('state-' + connection.marketplace);
    if (!badge) continue;
    badge.textContent = {
      unconfigured: 'Aguardando conexão',
      validating: 'Validando no navegador…',
      ready: 'Leitura e link confirmados',
      attention: 'Produto de teste não validado',
    }[connection.state];
    badge.className =
      'badge ' +
      (connection.state === 'ready' ? '' : connection.state === 'attention' ? 'error' : 'neutral');
    const error = $('error-' + connection.marketplace);
    error.textContent = connection.last_error;
    error.hidden = !connection.last_error;
    const button = document.querySelector(
      `[data-validate-store="${connection.marketplace}"] button`,
    );
    actionState(
      button,
      connection.state === 'validating'
        ? 'Validando conexão…'
        : connection.state === 'ready'
          ? 'Revalidar produto'
          : connection.state === 'attention'
            ? 'Testar produto novamente'
            : 'Testar produto',
      !p.bridgeConnected || connection.state === 'validating',
    );
    if (button) button.title = !p.bridgeConnected ? 'Conecte primeiro a extensão ao painel.' : '';
    renderDiagnostic(connection.marketplace, p.diagnostics?.[connection.marketplace], p);
  }
}
function renderDiagnostic(marketplace, d, p) {
  const list = $('diagnostic-' + marketplace),
    error = $('diagnosticError-' + marketplace),
    button = document.querySelector(`[data-test-store="${marketplace}"]`);
  if (!list || !error) return;
  const running = d?.state === 'running';
  actionState(button, running ? 'Testando…' : 'Testar agora', !p.bridgeConnected || running);
  const steps = d?.steps || [];
  list.hidden = !steps.length && !running;
  list.innerHTML =
    steps
      .map(
        (s) =>
          `<li class="${s.ok ? 'ok' : 'failed'}">${s.ok ? '✓' : '✗'} ${esc(stepLabels[s.name] || s.name)} · ${(s.ms / 1000).toFixed(1)} s${s.ok || !s.detail ? '' : ` — ${esc(s.detail)}`}</li>`,
      )
      .join('') + (running ? '<li class="muted">Em andamento…</li>' : '');
  error.textContent = d?.state === 'failed' ? d.error : '';
  error.hidden = d?.state !== 'failed';
}
function renderSettings() {
  document
    .querySelectorAll('[data-settings-tab]')
    .forEach((b) =>
      b.setAttribute('aria-current', b.dataset.settingsTab === settingsTab ? 'step' : 'false'),
    );
  const target = $('settingsContent');
  if (settingsTab === 'connections') {
    target.innerHTML = `<div class="settings-grid"><article class="settings-card"><h2>Navegador</h2><p id="bridgeHelp">Use o navegador onde suas contas afiliadas já estão conectadas. Instale a extensão e conecte-a a este painel.</p><span id="bridgeStatus" class="badge neutral"></span><div class="form-actions"><a href="/downloads/browser-extension.zip" class="secondary button-link" download>Baixar extensão</a><button id="pairExtension">Conectar extensão</button></div><details><summary>Como instalar ou atualizar</summary><p>Extraia o ZIP, abra chrome://extensions ou edge://extensions e ative o modo do desenvolvedor. Use Carregar sem compactação e selecione a pasta extraída. Depois, recarregue este painel e clique em Conectar extensão.</p></details></article><article class="settings-card"><h2>WhatsApp</h2><p id="waStatus"></p><img id="waQr" class="qr" alt="QR para conectar seu WhatsApp" hidden><p id="waDiagnostic" class="connection-warning">${esc(view.whatsapp?.lastError || '')}</p><button id="connectWa" class="secondary">${view.whatsapp?.state === 'connected' ? 'Conferir conexão' : 'Conectar WhatsApp'}</button></article><article class="settings-card"><h2>Shopee — API de afiliado</h2><p>Com o App ID e o Secret da API aberta de afiliados da Shopee, o Offer gera o link curto sem abrir o gerador da página. Sem eles, o gerador da página continua sendo usado.</p><span id="shopeeApiStatus" class="badge neutral">Carregando…</span><form id="shopeeApiForm"><label>App ID<input name="appId" required maxlength="64" autocomplete="off"></label><label>Secret<input name="secret" type="password" maxlength="200" autocomplete="new-password" placeholder="Deixe em branco para manter o atual"></label><p id="shopeeApiResult" class="muted" hidden></p><div class="form-actions"><button type="submit">Salvar</button><button type="button" id="shopeeApiTest" class="secondary">Testar</button><button type="button" id="shopeeApiRemove" class="text-button">Remover</button></div></form></article></div><p class="muted">Banco de dados: <span id="dbPath">…</span></p>
    <h2>Teste das lojas</h2><p>Com sua conta afiliada aberta no navegador, teste o link da página de um produto. O Offer confere o anúncio, o menor preço total e sua condição de pagamento, a disponibilidade e o link afiliado. Isso não envia mensagens.</p>
    <div class="settings-grid">${Object.entries(names)
      .map(
        ([key, label]) =>
          `<article class="settings-card"><h3>${label}</h3><span id="state-${key}" class="badge neutral">Aguardando conexão</span><p>${key === 'mercadolivre' ? 'Entre na sua conta e confira se a ferramenta de afiliados aparece na página do produto.' : 'Conclua seu cadastro de afiliado e entre na conta antes de validar.'}</p><form data-validate-store="${key}"><label>Link de um produto<input name="productUrl" type="url" required placeholder="https://…"></label><p id="error-${key}" class="inline-error" hidden></p><button type="submit" class="secondary">Validar conexão</button></form><div class="form-actions"><button type="button" class="secondary" data-test-store="${key}">Testar agora</button></div><p class="muted">Testar agora pesquisa um produto e lê preço, estoque e link afiliado de ponta a ponta, sem precisar de link.</p><ol id="diagnostic-${key}" class="diagnostic-steps" hidden></ol><p id="diagnosticError-${key}" class="inline-error" hidden></p></article>`,
      )
      .join('')}</div>`;
    $('pairExtension').onclick = (e) =>
      act(e.currentTarget, async () => {
        extensionId = null;
        window.postMessage({ source: 'offer-panel', type: 'identify' }, location.origin);
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (!extensionId)
          throw new Error('Instale ou recarregue a extensão e atualize este painel.');
        const r = await api('/api/bridge/pair', { extensionId });
        window.postMessage(
          { source: 'offer-panel', type: 'pair', token: r.token },
          location.origin,
        );
        pairingUntil = Date.now() + 15000;
        setTimeout(() => {
          if (pairingUntil && !view.platform?.bridgeConnected) {
            pairingUntil = 0;
            updateConnectionStatus();
            toast(
              'A extensão ainda não confirmou a conexão. Confira se está ativa e tente novamente.',
              true,
            );
          }
        }, 15000);
        toast('Conexão solicitada à extensão. Aguarde a confirmação.');
      });
    $('connectWa').onclick = (e) =>
      act(e.currentTarget, async () => {
        await api('/api/whatsapp/connect', {});
        await refresh(true);
        if (view.whatsapp?.state === 'disconnected' && view.whatsapp?.lastError)
          throw new Error(
            view.whatsapp.errorMessage ||
              'A conexão com o WhatsApp falhou. Confira o aviso nesta seção e tente novamente.',
          );
        toast(
          view.whatsapp?.state === 'connected'
            ? 'WhatsApp conectado.'
            : view.whatsapp?.state === 'qr'
              ? 'Escaneie o QR com o WhatsApp no celular.'
              : 'Conexão iniciada. Aguarde o QR ou a confirmação.',
        );
      });
    target.querySelectorAll('[data-validate-store]').forEach(
      (form) =>
        (form.onsubmit = (e) => {
          e.preventDefault();
          act(e.submitter, async () => {
            if (!view.platform?.bridgeConnected)
              throw new Error('Conecte primeiro a extensão ao painel.');
            await api('/api/platform/validate', {
              marketplace: form.dataset.validateStore,
              productUrl: form.elements.productUrl.value,
            });
            toast(
              'Teste enviado ao navegador. Aguarde a leitura do produto e a conferência do link afiliado.',
            );
            await refresh(true);
          });
        }),
    );
    target.querySelectorAll('[data-test-store]').forEach(
      (button) =>
        (button.onclick = (e) =>
          act(e.currentTarget, async () => {
            if (!view.platform?.bridgeConnected)
              throw new Error('Conecte primeiro a extensão ao painel.');
            await api('/api/platform/test', { marketplace: button.dataset.testStore });
            toast('Teste iniciado no navegador. As etapas aparecem aqui conforme terminam.');
            await refresh(true);
          })),
    );
    loadShopeeApi();
    updateConnectionStatus();
  }
  if (settingsTab === 'groups') {
    const configured = view.platform?.groups || [];
    target.innerHTML = `<article class="settings-card"><div class="card-heading"><div><h2>Grupos de destino</h2><p>Cada grupo tem seus próprios horários e intervalo. Horários de Brasília. Início igual ao fim permite o dia inteiro.</p></div><button id="loadGroups" class="secondary">Carregar grupos</button></div><div id="availableGroups"></div></article><div id="groupCards" class="settings-grid">${configured.map(groupForm).join('')}</div>`;
    $('loadGroups').onclick = (e) =>
      act(e.currentTarget, async () => {
        const availableGroups = $('availableGroups'),
          loadButton = $('loadGroups');
        const r = await api('/api/whatsapp/groups');
        if (!availableGroups.isConnected) return;
        availableGroups.innerHTML = r.groups.length
          ? `<label>Escolha um grupo<select id="newGroup"><option value="">Selecionar…</option>${r.groups.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></label>`
          : '<p>Nenhum grupo encontrado nesta conta.</p>';
        if ($('newGroup'))
          $('newGroup').onchange = () => {
            const g = r.groups.find((v) => v.id === $('newGroup').value);
            if (!g) return;
            const existing = document.querySelector(`[data-group-form="${CSS.escape(g.id)}"]`);
            if (existing) {
              existing.scrollIntoView({ block: 'center' });
              existing.querySelector('input').focus();
              return;
            }
            $('groupCards').insertAdjacentHTML(
              'beforeend',
              groupForm({
                ...g,
                enabled: 1,
                start_minute: 480,
                end_minute: 1320,
                interval_minutes: 60,
                niches: [],
                stores: Object.keys(names),
                min_cents: 0,
                max_cents: null,
                min_discount: 20,
                min_score: 0,
              }),
            );
            bindGroups();
          };
        loadButton.textContent = 'Atualizar grupos';
        toast(
          r.groups.length
            ? `${r.groups.length} grupo(s) carregado(s). Escolha um grupo para configurar.`
            : 'Nenhum grupo encontrado nesta conta.',
        );
      });
    bindGroups();
  }
  if (settingsTab === 'topics') {
    const topics = view.platform?.topics || [];
    target.innerHTML = `<div class="settings-grid"><article class="settings-card"><h2 id="topicFormTitle">Novos termos extras</h2><p>Os nichos de cada grupo já têm suas buscas. Aqui entram termos a mais. Faixa de preço e lojas vêm do grupo.</p><form id="topicForm"><input name="id" type="hidden"><label>Nome<input name="name" required maxlength="100" placeholder="Ex.: Casa e cozinha"></label><label>Termos de busca, separados por vírgula<input name="keywords" required placeholder="Ex.: cafeteira, panela, organizador"></label><span class="field-label">Grupos de destino</span><div class="check-list">${groupChecks('groupIds')}</div><label class="check"><input name="enabled" type="checkbox" checked> Ativo</label><div class="form-actions"><button type="submit">Salvar termos</button><button type="button" id="resetTopic" class="text-button">Limpar</button></div></form></article><div>${topics.length ? topics.map((t) => `<article class="settings-card"><div class="card-heading"><h3>${esc(t.name)}</h3><span class="badge ${t.enabled ? '' : 'neutral'}">${t.enabled ? 'Ativo' : 'Pausado'}</span></div><p>${esc(t.keywords.join(', '))}</p><small>${esc(groupNames(t.groupIds))}</small><div class="form-actions"><button class="secondary small" data-edit-topic="${t.id}">Editar termos</button></div></article>`).join('') : empty('Quer buscar algo além dos nichos?', 'Cadastre termos extras e escolha os grupos de destino.')}</div></div>`;
    const form = $('topicForm');
    bindSaveFeedback(form, 'Salvar termos');
    form.onsubmit = (e) => {
      e.preventDefault();
      act(e.submitter, async () => {
        const f = form.elements;
        await api('/api/platform/topics', {
          ...(f.id.value ? { id: Number(f.id.value) } : {}),
          name: f.name.value,
          keywords: f.keywords.value
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
          groupIds: [...form.querySelectorAll('[name=groupIds]:checked')].map((v) => v.value),
          enabled: f.enabled.checked,
        });
        settingsRendered = false;
        await refresh(true);
        toast('Termos salvos. Entram nas próximas buscas e nos links adicionados.');
      });
    };
    $('resetTopic').onclick = () => {
      form.reset();
      form.elements.id.value = '';
      $('topicFormTitle').textContent = 'Novos termos extras';
      actionState(form.querySelector('button[type=submit]'), 'Salvar termos');
    };
    target.querySelectorAll('[data-edit-topic]').forEach(
      (b) =>
        (b.onclick = () => {
          const t = topics.find((v) => v.id === Number(b.dataset.editTopic)),
            f = form.elements;
          f.id.value = t.id;
          f.name.value = t.name;
          f.keywords.value = t.keywords.join(', ');
          f.enabled.checked = !!t.enabled;
          form
            .querySelectorAll('[name=groupIds]')
            .forEach((c) => (c.checked = t.groupIds.includes(c.value)));
          $('topicFormTitle').textContent = 'Editar termos extras';
          actionState(form.querySelector('button[type=submit]'), 'Salvar alterações dos termos');
          f.name.focus();
        }),
    );
  }
  if (settingsTab === 'sources') renderSources(target);
  if (settingsTab === 'monitor') renderMonitor(target);
}
async function renderMonitor(target) {
  target.innerHTML = '<p class="muted">Carregando monitor…</p>';
  let monitors;
  try {
    monitors = (await api('/api/monitors')).monitors;
  } catch (e) {
    if (settingsTab === 'monitor')
      target.innerHTML = `<p class="inline-error">${esc(e.message)}</p>`;
    return;
  }
  if (settingsTab !== 'monitor') return;
  target.innerHTML = `<div class="settings-grid"><article class="settings-card"><h2>Monitorar um produto</h2><p>Para reativar ou mudar o alvo, adicione o mesmo link de novo. O Offer confere o produto na página da loja a cada 6 horas. Quando o preço chega ao alvo e o produto está disponível, ele vira oferta e passa pelos filtros dos grupos.</p><form id="monitorForm"><label>Link do produto<input name="productUrl" type="url" required maxlength="2048" placeholder="https://..."></label><label>Preço alvo (R$)<input name="targetPrice" required inputmode="decimal" placeholder="50,00"></label><div class="form-actions"><button type="submit">Monitorar</button></div></form></article><div>${
    monitors.length
      ? monitors
          .map(
            (m) =>
              `<article class="settings-card"><div class="card-heading"><h3>${esc(names[m.marketplace] || m.marketplace)} · ${esc(m.productKey)}</h3><span class="badge ${m.enabled ? '' : 'neutral'}">${m.enabled ? 'Ligado' : 'Desligado'}</span></div><p class="muted"><a href="${safeUrl(m.productUrl) || '#'}" target="_blank" rel="noopener">${esc(m.productUrl)}</a></p><small>Preço alvo: ${money(m.targetCents)}</small><small>Último preço: ${m.lastPriceCents == null ? '—' : money(m.lastPriceCents)}</small><small>Menor preço visto: ${m.lowestPriceCents == null ? '—' : money(m.lowestPriceCents)}</small><small>Última checagem: ${m.lastCheckedAt ? esc(date(m.lastCheckedAt)) : 'ainda não checado'}</small>${m.enabled ? `<div class="form-actions"><button class="secondary small" data-monitor-off="${m.id}">Desligar</button></div>` : ''}</article>`,
          )
          .join('')
      : empty(
          'Nenhum produto monitorado.',
          'Cole o link de um produto e o preço que você quer pagar.',
        )
  }</div></div>`;
  target.querySelectorAll('[data-monitor-off]').forEach(
    (b) =>
      (b.onclick = () =>
        act(b, async () => {
          await api(`/api/monitors/${b.dataset.monitorOff}`, undefined, 'DELETE');
          await renderMonitor(target);
        })),
  );
  const form = $('monitorForm');
  form.onsubmit = (e) => {
    e.preventDefault();
    const reais = Number(form.elements.targetPrice.value.replace(/\./g, '').replace(',', '.'));
    act(e.submitter, async () => {
      await api('/api/monitors', {
        productUrl: form.elements.productUrl.value.trim(),
        targetCents: Number.isFinite(reais) ? Math.round(reais * 100) : 0,
      });
      await renderMonitor(target);
      toast('Produto no monitor.');
    });
  };
}
async function renderSources(target) {
  target.innerHTML = '<p class="muted">Carregando fontes…</p>';
  let sources;
  try {
    sources = (await api('/api/sources')).sources;
  } catch (e) {
    if (settingsTab === 'sources')
      target.innerHTML = `<p class="inline-error">${esc(e.message)}</p>`;
    return;
  }
  if (settingsTab !== 'sources') return;
  const nicheOptions = (view.platform?.niches || [])
    .map((n) => `<option value="${esc(n.id)}">${esc(n.label)}</option>`)
    .join('');
  target.innerHTML = `<div class="settings-grid"><article class="settings-card"><h2>Adicionar canal do Telegram</h2><p>O Offer lê a prévia pública do canal, abre cada link de loja e confere o produto na página da loja. O link enviado leva sempre a sua tag.</p><form id="sourceForm"><label>Canal<input name="address" required maxlength="200" placeholder="t.me/nomedocanal ou @nomedocanal"></label><label>Nicho do canal<select name="niche"><option value="">Sem nicho</option>${nicheOptions}</select></label><div class="form-actions"><button type="submit">Adicionar canal</button></div></form></article><div>${
    sources.length
      ? sources
          .map(
            (s) =>
              `<article class="settings-card"><div class="card-heading"><h3>${esc(s.label)}</h3><span class="badge ${s.enabled ? '' : 'neutral'}">${s.enabled ? 'Ligada' : 'Desligada'}</span></div><p class="muted">${s.kind === 'promobit' ? 'Promobit' : 'Telegram'}${s.niche ? ' · ' + esc((view.platform?.niches || []).find((n) => n.id === s.niche)?.label || s.niche) : ''}</p><small>Última leitura: ${s.lastReadAt ? esc(date(s.lastReadAt)) : 'ainda não lida'}</small>${s.lastError ? `<p class="inline-error">${esc(s.lastError)}</p>` : ''}<div class="form-actions"><button class="secondary small" data-source-toggle="${s.id}" data-enabled="${s.enabled ? '0' : '1'}">${s.enabled ? 'Desligar' : 'Ligar'}</button></div></article>`,
          )
          .join('')
      : empty('Nenhuma fonte ainda.', 'Adicione um canal público do Telegram.')
  }</div></div>`;
  target.querySelectorAll('[data-source-toggle]').forEach(
    (b) =>
      (b.onclick = () => {
        const enable = b.dataset.enabled === '1';
        if (enable && !confirm('Você assume os termos de uso deste site')) return;
        act(b, async () => {
          await api(`/api/sources/${b.dataset.sourceToggle}`, { enabled: enable });
          await renderSources(target);
        });
      }),
  );
  const form = $('sourceForm');
  form.onsubmit = (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      await api('/api/sources', {
        kind: 'telegram',
        address: form.elements.address.value,
        niche: form.elements.niche.value,
      });
      await renderSources(target);
      toast('Canal adicionado, desligado. Ligue quando quiser que o Offer leia.');
    });
  };
}
function groupForm(g) {
  const niches = g.niches ?? [],
    stores = g.stores ?? Object.keys(names),
    minCents = g.min_cents ?? 0,
    minDiscount = g.min_discount ?? 20,
    minScore = g.min_score ?? 0;
  return `<form class="settings-card" data-group-form="${esc(g.id)}"><h3>${esc(g.name)}</h3><label class="check"><input name="enabled" type="checkbox" ${g.enabled ? 'checked' : ''}> Enviar ofertas a este grupo</label><div class="fields-row"><label class="field-label">Início<input name="start" type="time" required value="${time(g.start_minute)}"></label><label class="field-label">Fim<input name="end" type="time" required value="${time(g.end_minute)}"></label></div><label>Intervalo entre envios (minutos)<input name="interval" type="number" min="1" max="1440" required value="${g.interval_minutes}"></label><span class="field-label">Nichos</span><div class="check-list">${(view.platform?.niches || []).map((n) => `<label class="check"><input name="niches" type="checkbox" value="${esc(n.id)}" ${niches.includes(n.id) ? 'checked' : ''}>${esc(n.label)}</label>`).join('')}</div><span class="field-label">Lojas</span><div class="check-list">${Object.entries(
    names,
  )
    .map(
      ([key, label]) =>
        `<label class="check"><input name="stores" type="checkbox" value="${key}" ${stores.includes(key) ? 'checked' : ''}>${label}</label>`,
    )
    .join(
      '',
    )}</div><div class="fields-row"><label class="field-label">Preço mínimo (R$)<input name="minPrice" type="number" min="0" step="0.01" value="${minCents / 100}" required></label><label class="field-label">Preço máximo (opcional)<input name="maxPrice" type="number" min="0" step="0.01" value="${g.max_cents == null ? '' : g.max_cents / 100}"></label></div><div class="fields-row"><label class="field-label">Desconto mínimo (%)<input name="minDiscount" type="number" min="0" max="100" step="1" value="${minDiscount}" required></label><label class="field-label">Nota mínima (0 a 100)<input name="minScore" type="number" min="0" max="100" step="1" value="${minScore}" required></label></div><p class="muted">Oferta sem preço "De" na página conta como 0% de desconto. Com o desconto mínimo acima de 0, ela não é enviada a este grupo.</p><p class="muted">Alterar as regras cancela os envios agendados deste grupo; eles são reavaliados automaticamente.</p><button type="submit" class="secondary">Salvar grupo</button></form>`;
}
function bindGroups() {
  document.querySelectorAll('[data-group-form]').forEach((form) => {
    if (form.dataset.bound) return;
    form.dataset.bound = 'true';
    bindSaveFeedback(form, 'Salvar grupo');
    form.onsubmit = (e) => {
      e.preventDefault();
      act(e.submitter, async () => {
        const submittedValues = JSON.stringify([...new FormData(form)]);
        const f = form.elements;
        await api('/api/platform/groups', {
          id: form.dataset.groupForm,
          enabled: f.enabled.checked,
          startMinute: minutes(f.start.value),
          endMinute: minutes(f.end.value),
          intervalMinutes: Number(f.interval.value),
          niches: [...form.querySelectorAll('[name=niches]:checked')].map((v) => v.value),
          stores: [...form.querySelectorAll('[name=stores]:checked')].map((v) => v.value),
          minCents: Math.round(Number(f.minPrice.value) * 100),
          maxCents: f.maxPrice.value ? Math.round(Number(f.maxPrice.value) * 100) : null,
          minDiscount: Number(f.minDiscount.value),
          minScore: Number(f.minScore.value),
        });
        await refresh(true);
        const unchanged = submittedValues === JSON.stringify([...new FormData(form)]);
        if (unchanged) markSaved(form, 'Salvo');
        toast(
          unchanged
            ? 'Grupo salvo com seus horários, nichos e regras.'
            : 'Grupo salvo. Há novas alterações neste formulário que ainda precisam ser salvas.',
        );
      });
    };
  });
}
document
  .querySelectorAll('[data-section]')
  .forEach((b) => (b.onclick = () => navigate(b.dataset.section)));
document.querySelectorAll('[data-settings-tab]').forEach(
  (b) =>
    (b.onclick = () => {
      settingsTab = b.dataset.settingsTab;
      renderSettings();
      settingsRendered = true;
    }),
);
document.querySelector('[data-open-queue]').onclick = () => navigate('deliveries');
document.querySelectorAll('[data-delivery-filter]').forEach(
  (b) =>
    (b.onclick = () => {
      deliveryFilter = b.dataset.deliveryFilter;
      document
        .querySelectorAll('[data-delivery-filter]')
        .forEach((n) => n.setAttribute('aria-pressed', String(n === b)));
      deliveryCursor = null;
      deliveryCursors.length = 0;
      refresh(true);
    }),
);
$('deliveryGroup').onchange = () => {
  deliveryCursor = null;
  deliveryCursors.length = 0;
  refresh(true);
};
$('deliveryNext').onclick = (e) =>
  act(e.currentTarget, async () => {
    deliveryCursors.push(deliveryCursor);
    deliveryCursor = view.pagination.nextCursor;
    await refresh(true);
  });
$('deliveryPrevious').onclick = (e) =>
  act(e.currentTarget, async () => {
    deliveryCursor = deliveryCursors.pop() ?? null;
    await refresh(true);
  });
document.querySelectorAll('[data-audit-filter]').forEach(
  (b) =>
    (b.onclick = () => {
      auditFilter = b.dataset.auditFilter;
      auditCursor = null;
      auditCursors.length = 0;
      refresh(true);
    }),
);
$('auditNext').onclick = (e) =>
  act(e.currentTarget, async () => {
    auditCursors.push(auditCursor);
    auditCursor = view.pagination.nextCursor;
    await refresh(true);
  });
$('auditPrevious').onclick = (e) =>
  act(e.currentTarget, async () => {
    auditCursor = auditCursors.pop() ?? null;
    await refresh(true);
  });
$('operationButton').onclick = (e) =>
  act(e.currentTarget, async () => {
    const active = !view.platform?.operationActive;
    if (active && setupStep()) throw new Error(setupStep()[0]);
    await api('/api/operation', { active });
    await refresh(true);
    toast(
      active
        ? 'Operação iniciada: busca, leitura e envios automáticos.'
        : 'Operação pausada. Nenhuma nova busca, leitura ou envio será iniciado.',
    );
  });
$('linkForm').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    const f = $('linkForm').elements;
    if (!f.topicId.value)
      throw new Error('Cadastre termos extras ativos antes de adicionar links.');
    await api('/api/links', { productUrl: f.productUrl.value, topicId: Number(f.topicId.value) });
    f.productUrl.value = '';
    await refresh(true);
    toast(
      view.platform?.operationActive
        ? 'Link adicionado. O navegador lerá o produto e aplicará as regras dos grupos.'
        : 'Link adicionado. A leitura começa quando a operação for iniciada.',
    );
  });
};
$('closeToast').onclick = () => ($('toast').hidden = true);
document.addEventListener('click', (e) => {
  const close = e.target.closest('[data-close]');
  if (close) $(close.dataset.close).close();
  const setupAction = e.target.closest('[data-go-settings]');
  if (setupAction) {
    settingsTab = setupAction.dataset.goSettings || 'connections';
    settingsRendered = false;
    navigate('settings');
  }
  const cancel = e.target.closest('[data-cancel]');
  if (cancel)
    act(cancel, async () => {
      await api(`/api/queue/${cancel.dataset.cancel}/cancel`, {});
      await refresh(true);
      toast('Envio cancelado.');
    });
  const retry = e.target.closest('[data-retry]');
  if (retry)
    act(retry, async () => {
      if (
        !confirm('Confira o grupo no WhatsApp. Você confirma que esta mensagem NÃO foi recebida?')
      )
        return;
      await api(`/api/queue/${retry.dataset.retry}/retry`, { confirmedNotSent: true });
      await refresh(true);
      toast('Nova tentativa solicitada. Os dados serão verificados antes do envio.');
    });
  const message = e.target.closest('[data-delivery-message]');
  if (message) {
    const d = view.deliveries.find((v) => v.id === Number(message.dataset.deliveryMessage));
    $('detailTitle').textContent = 'Mensagem do envio';
    $('detailContent').innerHTML =
      `<p>${esc(labels[d.state])} · ${esc(groupNames([d.destination]))}</p><pre class="message-preview">${esc(d.sent_message || d.approved_message || 'Este envio antigo não tem mensagem registrada.')}</pre>`;
    showDialog('detailDialog');
  }
});
window.addEventListener('message', (event) => {
  if (
    event.source !== window ||
    event.origin !== location.origin ||
    event.data?.source !== 'offer-extension'
  )
    return;
  if (event.data.type === 'identity') extensionId = event.data.extensionId;
  if (event.data.type === 'paired') {
    toast('Extensão conectada. Agora valide as contas das lojas.');
    setTimeout(() => refresh(), 1500);
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer);
  else refresh().then(schedule);
});
await refresh();
schedule();
