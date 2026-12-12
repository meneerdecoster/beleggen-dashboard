// ===== Tab "Planning" =====
// Leest planning.json uit de privé repo beleggen-data (zelfde token als data.json).
// planning.json wordt opgebouwd uit het tabblad 'Planning 2027' in de Google Sheet
// 'Privé // Financiën'. Bijwerken: sheet aanpassen en Claude vragen "pas de webpagina 'planning' aan".

const PLAN = { data: null, loading: false, error: null };

const POT_STYLE = {
  'Vermogen':     { color: 'var(--c-etf)' },
  'Vaste lasten': { color: 'var(--c-cash)' },
  'Leven':        { color: 'var(--c-zilver)' },
  'Genieten':     { color: 'var(--c-bitcoin)' }
};
const POT_ORDER = ['Vermogen', 'Vaste lasten', 'Leven', 'Genieten'];
const fmtEUR0 = new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const pctOf = (v, t) => (t ? (v / t * 100) : 0).toFixed(1).replace('.', ',') + '%';
const planTag = (r) => {
  if (!r || !r.status) return '';
  const cmp = /vergelijk|nakijk/i.test(r.status);
  const info = r.statusInfo || r.status;
  return `<button type="button" class="plan-ico ${cmp ? 'is-cmp' : 'is-ok'}" data-info="${esc(info)}" aria-label="${esc(r.status)}">${cmp ? '⇄' : '✓'}</button>`;
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function fetchPlanning(token) {
  const url = `https://api.github.com/repos/${CONFIG.owner}/${CONFIG.dataRepo}/contents/planning.json?ref=${CONFIG.branch}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, cache: 'no-store' });
  if (!res.ok) { const err = new Error('planning fetch failed'); err.status = res.status; throw err; }
  const json = await res.json();
  return JSON.parse(decodeURIComponent(escape(atob(json.content.replace(/\n/g, '')))));
}

async function ensurePlanning(force) {
  if (PLAN.loading) return;
  if (!PLAN.data) {
    // laatst gekende planning meteen tonen
    try { PLAN.data = JSON.parse(localStorage.getItem('vermogen_plan_cache') || 'null'); } catch (e) {}
    if (PLAN.data && STATE.route === 'planning') renderPlanning();
  }
  if (PLAN.fresh && !force) return;
  PLAN.loading = true; PLAN.error = null;
  try {
    const fresh = await fetchPlanning(getToken());
    const changed = JSON.stringify(fresh) !== JSON.stringify(PLAN.data);
    PLAN.data = fresh; PLAN.fresh = true;
    try { localStorage.setItem('vermogen_plan_cache', JSON.stringify(fresh)); } catch (e) {}
    PLAN.loading = false;
    if (changed && STATE.route === 'planning') renderPlanning();
  } catch (e) {
    PLAN.loading = false;
    if (!PLAN.data) { PLAN.error = e.status === 404 ? 'planning.json staat nog niet in beleggen-data.' : 'Planning kon niet geladen worden.'; if (STATE.route === 'planning') renderPlanning(); }
  }
}

function planModel(d) {
  const I = d.inkomen;
  const pots = POT_ORDER.map(name => {
    const rows = d.posten.filter(p => p.potje === name);
    const posts = [];
    rows.forEach(r => {
      let p = posts.find(x => x.name === r.post);
      if (!p) { p = { name: r.post, v: 0, rows: [], echt2025: null, echt2026: null, pot: name }; posts.push(p); }
      p.v += r.maand; p.rows.push(r);
      if (r.echt2025 != null) p.echt2025 = r.echt2025;
      if (r.echt2026 != null) p.echt2026 = r.echt2026;
    });
    posts.forEach(p => { p.id = 'p_' + name + '_' + p.name; });
    return { name, color: POT_STYLE[name].color, posts, v: posts.reduce((s, p) => s + p.v, 0) };
  });
  const etfM = pots[0].posts.find(p => /Michaël/.test(p.name));
  const privM = pots.flatMap(p => p.posts).find(x => /^Privé Michaël/.test(x.name));
  pots.forEach(p => { p.vJoint = p.posts.filter(x => x !== etfM && x !== privM).reduce((s, x) => s + x.v, 0); });
  return { I, pots, etfM, privM, total: I.totaalNetto };
}

function renderPlanning() {
  const el = document.getElementById('route-planning');
  if (!PLAN.data) {
    el.innerHTML = `<section class="block"><div class="chart-empty">${PLAN.error ? esc(PLAN.error) : 'Planning laden…'}</div></section>`;
    if (!PLAN.error && !PLAN.loading) ensurePlanning();
    return;
  }
  const M = planModel(PLAN.data), I = M.I, bl = blurCls();
  const money = (v, f = fmtEUR0) => `<span class="${bl}">${f.format(v)}</span>`;

  el.innerHTML = `
  <div class="plan-head">
    <div>
      <div class="hero-label">Financiële planning · per maand</div>
      <h1 class="plan-title">Waar ons inkomen naartoe gaat</h1>
    </div>
    <div class="plan-badge"><i></i>Vanaf januari 2027</div>
  </div>

  <section class="block plan-hundred">
    <div class="block-head"><h2 class="block-title">Van elke €100 die binnenkomt</h2>
      <span class="plan-muted">Netto gezinsinkomen <b>${money(M.total)}</b> / maand</span></div>
    <div class="plan-stack">${M.pots.map(p => `<i style="width:${p.v / M.total * 100}%;background:${p.color}"></i>`).join('')}</div>
    <div class="plan-hgrid">${M.pots.map(p => `<div>
      <div class="plan-hl"><i style="background:${p.color}"></i>${p.name}</div>
      <div class="plan-big num">€${Math.round(p.v / M.total * 100)}<small>van €100</small></div>
      <div class="plan-muted num">${money(p.v)} / maand · ${money(p.v * 12)} / jaar</div></div>`).join('')}</div>
  </section>

  <section class="block">
    <div class="block-head"><h2 class="block-title">Geldstroom</h2>
      <span class="plan-muted">Inkomen → rekening → potje → post</span></div>
    <p class="block-sub">Beweeg over (of tik op) een stroom, rekening of post voor de details.</p>
    <div class="plan-flow-scroll"><svg id="planFlow" role="img" aria-label="Geldstroom van inkomen naar potjes en posten"></svg></div>
  </section>

  <section class="block">
    <h2 class="block-title">Maandelijkse overschrijvingen</h2>
    <p class="block-sub">Wat er elke maand van welke rekening naar welke rekening gaat. Vaste opdrachten stel je één keer in; het beleggen doe je zelf op één vast moment per maand.</p>
    <div class="plan-tx">
      ${[
        ['Komt binnen', 'Loon Sévérine', 'AgODi', 'Gezamenlijke zichtrekening', I.severineNetto, 'Laatste werkdag van de maand', 'auto'],
        ['Komt binnen', 'Loon Michaël', 'Vanbreda', 'Privérekening Michaël', I.michaelNetto, 'Rond het einde van de maand', 'auto'],
        ['Komt binnen', 'Groeipakket', 'MyFamily', 'Gezamenlijke zichtrekening', I.groeipakket + I.schooltoeslag, 'Rond de 8e', 'auto'],
        ['Komt binnen', 'Maaltijdcheques', 'Vanbreda', 'Maaltijdchequekaart', I.maaltijdcheques, 'Per gewerkte dag', 'auto'],
        ['Doorlopende opdracht', 'Vaste storting Michaël', 'Privérekening Michaël', 'Gezamenlijke zichtrekening', I.vasteStorting, 'De 1e van de maand', 'order'],
        ['Doorlopende opdracht', 'Naar Gezin-ETF', 'Gezamenlijke zichtrekening', 'MeDirect Gezin', (PLAN.data.posten.find(p => p.post === 'Gezin-ETF') || {}).maand || 0, 'De 2e van de maand', 'order'],
        ['Doorlopende opdracht', 'Naar wereld-ETF', 'Privérekening Michaël', 'MeDirect Beleggingen', M.etfM ? M.etfM.v : I.overschotMichael, 'De 2e van de maand', 'order'],
        ['Zelf doen', 'SPYI kopen (Gezin)', 'MeDirect Gezin', 'Wereld-ETF', null, 'Beleggingsmoment, rond de 3e', 'manual'],
        ['Zelf doen', 'SPYI kopen (Mich)', 'MeDirect Beleggingen', 'Wereld-ETF', null, 'Beleggingsmoment, rond de 3e', 'manual'],
        ['Domiciliëring', 'Lening, energie, verzekeringen', 'Gezamenlijke zichtrekening', 'Bank en leveranciers', M.pots[1].v, 'Verspreid over de maand', 'auto'],
      ].map(([kind, what, from, to, amt, when, cls]) => `<div class="plan-tx-row is-${cls}">
        <span class="plan-tx-kind">${kind}</span>
        <div class="plan-tx-main"><b>${esc(what)}</b><span>${esc(from)} → ${esc(to)}</span></div>
        <div class="plan-tx-when">${esc(when)}</div>
        <div class="plan-tx-amt num">${amt != null ? money(amt, fmtEUR) : 'saldo'}</div>
      </div>`).join('')}
    </div>
    <p class="plan-foot" style="margin-top:12px">Na de vaste storting en de belegging blijft er op de gezamenlijke rekening genoeg over voor de vaste lasten en de dagelijkse uitgaven. Het bedrag van de vaste lasten is een benadering per maand; sommige kosten komen per kwartaal of per jaar.</p>
  </section>

  <section class="block">
    <h2 class="block-title">Afspraken</h2>
    <div class="plan-rules">
      <div><b>Vaste storting</b><span class="num">${money(I.vasteStorting, fmtEUR)}</span><p>Ieder elke maand, via een doorlopende opdracht naar de gezamenlijke zichtrekening. Gelijk aan het gewone maandloon van Sévérine.</p></div>
      <div><b>Vakantiegeld (juni)</b><span class="num">= vakantie</span><p>Sévérines vakantiegeld komt op de gezamenlijke rekening en Michaël stort hetzelfde bedrag bij. Daarmee betalen jullie de vakantie; wat overblijft gaat naar de buffer of Gezin-ETF.</p></div>
      <div><b>13e maand (januari)</b><span class="num">vrij te verdelen</span><p>Sévérines eindejaarstoelage en evenveel uit Michaëls 13e maand. Jullie verdelen dat samen: buffer, extra beleggen of iets groters.</p></div>
      <div><b>Overschot Michaël</b><span class="num">${money(I.overschotMichael, fmtEUR)}</span><p>Netto loon min vaste storting. Daarvan gaat elke maand een vast bedrag van ${money(M.etfM ? M.etfM.v : I.overschotMichael, fmtEUR)} naar de wereld-ETF; de rest blijft privé voor Gloed en eigen uitgaven. Maaltijdcheques en de bedrijfswagen komen het gezin ten goede en worden niet verrekend.</p></div>
      <div><b>Kinderen ten laste</b><span class="num">bij niemand</span><p>Het belastingvoordeel komt via de jaarlijkse teruggave. Die gaat naar de gezamenlijke rekening en wordt in één keer belegd.</p></div>
    </div>
  </section>

  <section class="block">
    <h2 class="block-title">Wat zit er in elk potje</h2>
    <p class="block-sub">Per post: het budget per maand, wat erin zit en wanneer het bedrag laatst nagekeken is. Grijs: wat we in 2025 en 2026 echt uitgaven.</p>
    <div class="plan-alloc">${M.pots.map(p => `<div>
      <div class="plan-grp" style="border-color:${p.color}"><b><i style="background:${p.color}"></i>${p.name}</b>
        <div class="num"><span>${money(p.v)} / maand</span><span>${pctOf(p.v, M.total)}</span></div></div>
      ${p.posts.map(x => {
        const echt = [x.echt2025 != null ? '2025: ' + fmtEUR0.format(x.echt2025) : '', x.echt2026 != null ? '2026: ' + fmtEUR0.format(x.echt2026) : ''].filter(Boolean).join(' · ');
        const showRows = x.rows.length > 1 || x.rows[0].onderdeel;
        const tags = showRows ? '' : x.rows.map(r => planTag(r)).join('');
        return `<div class="plan-post"><div class="plan-post-top"><span>${esc(x.name)}${tags}</span><span class="num">${money(x.v)}</span></div>
        ${echt ? `<div class="plan-post-sub">Echt: <span class="${bl}">${echt}</span></div>` : ''}
        ${showRows ? `<ul>${x.rows.map(r => `<li><span>${esc(r.onderdeel || r.post)}${r.update ? `<em>${esc(r.update)}</em>` : ''}${planTag(r)}</span><span class="num ${bl}">${fmtEUR.format(r.maand)}</span></li>`).join('')}</ul>` : ''}
        </div>`; }).join('')}
    </div>`).join('')}</div>
  </section>

  <p class="plan-foot">Bron: ${esc(PLAN.data.meta?.bron || '')}${PLAN.data.meta?.bijgewerkt ? ' · bijgewerkt ' + fmtDate(PLAN.data.meta.bijgewerkt) : ''}</p>`;

  drawPlanFlow(M);
  initPlanIcons(el);
}

function initPlanIcons(el) {
  let pop = document.getElementById('planPop');
  if (!pop) { pop = document.createElement('div'); pop.id = 'planPop'; pop.className = 'plan-pop'; document.body.appendChild(pop); }
  const close = () => { pop.classList.remove('show'); pop.dataset.for = ''; };
  el.onclick = (e) => {
    const b = e.target.closest('.plan-ico');
    if (!b) return;
    e.stopPropagation();
    if (pop.classList.contains('show') && pop.dataset.for === b.dataset.info) return close();
    pop.textContent = b.dataset.info; pop.dataset.for = b.dataset.info;
    pop.classList.add('show');
    const r = b.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    let x = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8);
    let y = r.bottom + 8; if (y + h > innerHeight - 8) y = r.top - h - 8;
    pop.style.left = x + 'px'; pop.style.top = y + 'px';
  };
  if (!window._planPopBound) {
    window._planPopBound = true;
    document.addEventListener('click', (e) => { if (!e.target.closest('.plan-ico') && !e.target.closest('#planPop')) close(); });
    window.addEventListener('scroll', close, true);
  }
}

function drawPlanFlow(M) {
  const svg = document.getElementById('planFlow');
  const I = M.I, bl = blurCls();
  const K = 0.088, BAR = 12, BOX = 128;
  const X = { inc: 170, prive: 330, joint: 590, pot: 860, post: 1120 };
  const nodes = {}, links = [];
  const fmt = (v) => fmtEUR0.format(v);

  const flowPots = M.pots.map(p => ({ ...p, posts: p.posts.filter(x => x.v > 0.004) }));
  let y = 40;
  flowPots.forEach((p, pi) => {
    if (pi) y += 18;
    p.posts.forEach(x => {
      const h = x.v * K, slot = Math.max(h, 32);
      nodes[x.id] = { x: X.post, w: BAR, y: y + (slot - h) / 2, h, v: x.v, color: p.color, post: x };
      y += slot + 7;
    });
  });
  flowPots.forEach(p => {
    const f = nodes[p.posts[0].id], l = nodes[p.posts.at(-1).id];
    const h = p.v * K, c = (f.y + l.y + l.h) / 2;
    nodes['pot_' + p.name] = { x: X.pot, w: BOX, y: c - h / 2, h, v: p.v, color: p.color, pot: p };
  });
  const jointIn = I.instroomGezamenlijk;
  nodes.joint = { x: X.joint, w: BOX, y: nodes['pot_Vaste lasten'].y - 40, h: jointIn * K, v: jointIn, color: 'var(--primary)', hub: 'Gezamenlijke|zichtrekening' };
  nodes.prive = { x: X.prive, w: BOX, y: 40, h: I.michaelNetto * K, v: I.michaelNetto, color: 'var(--primary)', hub: 'Privérekening|Michaël' };
  const mV = I.michaelNetto + I.maaltijdcheques, gV = I.groeipakket + I.schooltoeslag;
  nodes.michael = { x: X.inc, w: BAR, y: 40, h: mV * K, v: mV, color: 'var(--text-2)', inc: [['Michaël', 'pf-nm'], [`€${(I.michaelBruto || 0).toLocaleString('nl-BE')} bruto`, 'pf-amt pf-faint ' + bl], [`${fmt(I.michaelNetto)} netto`, 'pf-amt ' + bl], [`+ ${fmt(I.maaltijdcheques)} maaltijdcheques`, 'pf-amt pf-faint ' + bl]] };
  nodes.severine = { x: X.inc, w: BAR, y: nodes.michael.y + nodes.michael.h + 90, h: I.severineNetto * K, v: I.severineNetto, color: 'var(--text-2)', inc: [['Sévérine', 'pf-nm'], [`${fmt(I.severineNetto)} netto`, 'pf-amt ' + bl], ['gewoon maandloon', 'pf-amt pf-faint']] };
  nodes.groei = { x: X.inc, w: BAR, y: nodes.severine.y + nodes.severine.h + 40, h: Math.max(gV * K, 2), v: gV, color: 'var(--text-2)', inc: [['Groeipakket', 'pf-nm'], [`${fmt(gV)}`, 'pf-amt ' + bl]] };
  const H = Math.max(y + 20, nodes.groei.y + nodes.groei.h + 40, nodes.joint.y + nodes.joint.h + 20);

  const L = (s, t, v, o = {}) => { if (v > 0.004) links.push({ s, t, v, ...o }); };
  const storting = I.vasteStorting + I.extraStorting;
  L('michael', 'prive', I.michaelNetto, { label: 'Netto loon Michaël' });
  L('prive', 'pot_Vermogen', M.etfM ? M.etfM.v : I.overschotMichael, { label: 'Vast bedrag → wereld-ETF' });
  if (M.privM) L('prive', 'pot_' + M.privM.pot, M.privM.v, { label: 'Privé Michaël (Gloed & eigen uitgaven)', note: 'Rest van het overschot, blijft op de privérekening' });
  L('prive', 'joint', storting, { label: 'Vaste storting Michaël', note: 'Doorlopende opdracht, gelijk aan het gewone maandloon van Sévérine' });
  L('michael', 'joint', I.maaltijdcheques, { label: 'Maaltijdcheques', via: X.prive + BOX + 30 });
  L('severine', 'joint', I.severineNetto, { label: 'Loon Sévérine (rechtstreeks)', note: 'Gewoon maandloon, rechtstreeks op de gezamenlijke rekening' });
  L('groei', 'joint', gV, { label: 'Groeipakket' });
  flowPots.forEach(p => L('joint', 'pot_' + p.name, p.vJoint, { label: `Naar potje ${p.name}` }));
  flowPots.forEach(p => p.posts.forEach(x => L('pot_' + p.name, x.id, x.v, { label: x.name })));

  Object.values(nodes).forEach(n => { n.o = 0; n.i = 0; });
  links.forEach(l => { const s = nodes[l.s], t = nodes[l.t]; l.w = l.v * K; l.y0 = s.y + s.o + l.w / 2; s.o += l.w; l.y1 = t.y + t.i + l.w / 2; t.i += l.w; });

  const band = (l) => {
    const s = nodes[l.s], t = nodes[l.t], x0 = s.x + s.w, x1 = t.x, h = l.w / 2;
    if (l.via) { const v = l.via, m = (v + x1) / 2;
      return `M${x0},${l.y0 - h} L${v},${l.y0 - h} C${m},${l.y0 - h} ${m},${l.y1 - h} ${x1},${l.y1 - h} L${x1},${l.y1 + h} C${m},${l.y1 + h} ${m},${l.y0 + h} ${v},${l.y0 + h} L${x0},${l.y0 + h} Z`; }
    const m = (x0 + x1) / 2;
    return `M${x0},${l.y0 - h} C${m},${l.y0 - h} ${m},${l.y1 - h} ${x1},${l.y1 - h} L${x1},${l.y1 + h} C${m},${l.y1 + h} ${m},${l.y0 + h} ${x0},${l.y0 + h} Z`;
  };
  const endColor = (id) => { const n = nodes[id]; return (n.pot || n.post) ? n.color : 'var(--primary)'; };
  const startColor = (id) => { const n = nodes[id]; return (n.pot || n.post) ? n.color : (n.inc ? 'var(--text-3)' : 'var(--primary)'); };

  let out = '<defs>';
  links.forEach((l, i) => { out += `<linearGradient id="pg${i}" gradientUnits="userSpaceOnUse" x1="${nodes[l.s].x + nodes[l.s].w}" x2="${nodes[l.t].x}"><stop offset="0" style="stop-color:${startColor(l.s)}"/><stop offset="1" style="stop-color:${endColor(l.t)}"/></linearGradient>`; });
  out += '</defs>';
  [['1 · Inkomen', X.inc + BAR / 2, 'middle'], ['2 · Rekening', X.prive + BOX / 2, 'middle'], ['3 · Potje', X.pot + BOX / 2, 'middle'], ['4 · Post', X.post, 'start']]
    .forEach(([t, x, a]) => out += `<text class="pf-col" x="${x}" y="16" text-anchor="${a}">${t}</text>`);

  { const m = nodes.michael, j = nodes.joint, x0 = m.x + BAR / 2, y0 = m.y + m.h + 44, x1 = j.x - 6, y1 = j.y + j.h * 0.3;
    out += `<path class="pf-car" d="M${x0},${m.y + m.h + 2} L${x0},${y0} C${x0 + 220},${y0} ${x1 - 160},${y1} ${x1},${y1}"/><circle cx="${x1}" cy="${y1}" r="3" class="pf-dot"/>`;
    out += `<text class="pf-note pf-halo" x="${x0 + 10}" y="${y0 + 17}">Bedrijfswagen + tankkaart (in natura)</text>`;
    out += `<text class="pf-note pf-halo pf-faint" x="${x0 + 10}" y="${y0 + 32}">geen eigen autokosten meer</text>`; }

  links.forEach((l, i) => { out += `<path class="pf-lnk" data-i="${i}" d="${band(l)}" fill="url(#pg${i})"/>`; });

  Object.entries(nodes).forEach(([id, n]) => {
    out += `<g class="pf-node" data-id="${esc(id)}">`;
    if (n.inc) {
      const cy = n.y + n.h / 2, lines = n.inc;
      out += `<rect x="${n.x}" y="${n.y}" width="${BAR}" height="${n.h}" rx="3" style="fill:${n.color}"/>`;
      lines.forEach(([t, c], k) => out += `<text class="${c}" x="${n.x - 12}" y="${cy - (lines.length - 1) * 8 + k * 16 + 4}" text-anchor="end">${esc(t)}</text>`);
    } else if (n.hub) {
      const [a, b] = n.hub.split('|'), cx = n.x + BOX / 2, cy = n.y + n.h / 2;
      out += `<rect x="${n.x}" y="${n.y}" width="${BOX}" height="${n.h}" rx="14" style="fill:${n.color}"/>`;
      out += `<text class="pf-in pf-hub" x="${cx}" y="${cy - 14}" text-anchor="middle">${a}</text><text class="pf-in pf-hub" x="${cx}" y="${cy + 3}" text-anchor="middle">${b}</text>`;
      out += `<text class="pf-ina pf-hub ${bl}" x="${cx}" y="${cy + 24}" text-anchor="middle">${fmt(n.v)}</text>`;
    } else if (n.pot) {
      const cx = n.x + BOX / 2, cy = n.y + n.h / 2, hd = Math.max(n.h, 46);
      out += `<rect x="${n.x}" y="${cy - hd / 2}" width="${BOX}" height="${hd}" rx="12" style="fill:${n.color}"/>`;
      out += `<text class="pf-in" x="${cx}" y="${cy - 3}" text-anchor="middle">${n.pot.name}</text>`;
      out += `<text class="pf-ina" x="${cx}" y="${cy + 14}" text-anchor="middle"><tspan class="${bl}">${fmt(n.v)}</tspan> · ${Math.round(n.v / M.total * 100)}%</text>`;
    } else {
      const cy = n.y + n.h / 2;
      out += `<rect x="${n.x}" y="${n.y}" width="${BAR}" height="${Math.max(n.h, 2)}" rx="3" style="fill:${n.color}"/>`;
      out += `<text class="pf-nm" x="${n.x + BAR + 12}" y="${cy - 3}">${esc(n.post.name)}</text>`;
      out += `<text x="${n.x + BAR + 12}" y="${cy + 13}"><tspan class="pf-amt ${bl}">${fmt(n.v)}</tspan><tspan class="pf-pct" dx="8">${pctOf(n.v, M.total)}</tspan></text>`;
    }
    out += '</g>';
  });

  [['michael', 'prive'], ['prive', 'joint'], ['prive', 'pot_Vermogen'], ['severine', 'joint']].forEach(([s, t]) => {
    const l = links.find(x => x.s === s && x.t === t); if (!l) return;
    const xm = (nodes[s].x + nodes[s].w + nodes[t].x) / 2, ym = (l.y0 + l.y1) / 2;
    out += `<text class="pf-amt pf-halo pf-strong ${bl}" x="${xm}" y="${ym + 4}" text-anchor="middle">${fmtEUR.format(l.v)}</text>`;
  });
  { const l = links.find(x => x.label === 'Maaltijdcheques');
    if (l) out += `<text class="pf-amt pf-halo pf-strong" x="${nodes.michael.x + BAR + 10}" y="${l.y0 + 18}"><tspan class="${bl}">${fmt(l.v)}</tspan> maaltijdcheques</text>`; }

  svg.setAttribute('viewBox', `-40 0 1420 ${Math.round(H)}`);
  svg.innerHTML = out;

  // interactie
  let tip = document.getElementById('planTip');
  if (!tip) { tip = document.createElement('div'); tip.id = 'planTip'; tip.className = 'plan-tip'; document.body.appendChild(tip); }
  const detList = (d) => d && d.length ? `<ul>${d.map(([a, b]) => `<li><span>${esc(a)}</span><span class="${bl}">${fmtEUR.format(b)}</span></li>`).join('')}</ul>` : '';
  const clear = () => svg.querySelectorAll('.on').forEach(n => n.classList.remove('on'));
  const on = (sel) => { const e = svg.querySelector(sel); if (e) e.classList.add('on'); };
  const show = (e, html) => {
    tip.innerHTML = html; tip.classList.add('show');
    const r = tip.getBoundingClientRect(); let x = e.clientX + 16, yy = e.clientY + 16;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 16; if (yy + r.height > innerHeight - 8) yy = e.clientY - r.height - 16;
    tip.style.left = Math.max(8, x) + 'px'; tip.style.top = Math.max(8, yy) + 'px';
  };
  const hide = () => { tip.classList.remove('show'); svg.classList.remove('has-focus'); clear(); };
  const nodeName = (id) => { const n = nodes[id]; return n.post ? n.post.name : n.pot ? n.pot.name : n.inc ? n.inc[0][0] : n.hub.replace('|', ' '); };
  const handle = (e) => {
    const ln = e.target.closest('.pf-lnk'), nd = e.target.closest('.pf-node'); clear();
    if (ln) {
      const l = links[ln.dataset.i], t = nodes[l.t];
      svg.classList.add('has-focus'); ln.classList.add('on'); on(`.pf-node[data-id="${l.s}"]`); on(`.pf-node[data-id="${l.t}"]`);
      const d = t.post ? t.post.rows.map(r => [r.onderdeel || r.post, r.maand]) : null;
      show(e, `<b>${esc(l.label)}</b><div class="t-amt"><span class="${bl}">${fmtEUR.format(l.v)}</span> · ${pctOf(l.v, M.total)}</div>${l.note ? `<div class="t-note">${esc(l.note)}</div>` : ''}${detList(d)}`);
    } else if (nd) {
      const id = nd.dataset.id, n = nodes[id];
      svg.classList.add('has-focus'); nd.classList.add('on');
      links.forEach((l, i) => { if (l.s === id || l.t === id) { on(`.pf-lnk[data-i="${i}"]`); on(`.pf-node[data-id="${l.s}"]`); on(`.pf-node[data-id="${l.t}"]`); } });
      const d = n.post ? n.post.rows.map(r => [r.onderdeel || r.post, r.maand]) : n.pot ? n.pot.posts.map(x => [x.name, x.v]) : null;
      show(e, `<b>${esc(nodeName(id))}</b><div class="t-amt"><span class="${bl}">${fmtEUR.format(n.v)}</span> · ${pctOf(n.v, M.total)}</div>${detList(d)}`);
    } else hide();
  };
  svg.onmousemove = handle; svg.onclick = handle; svg.onmouseleave = hide;
  document.getElementById('route-planning').onscroll = hide;
}
