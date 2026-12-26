// ============================================================
//  COPA ASLH — Campeonatos multi-modalidad
//  Fases (en orden, cada una se puede activar o no):
//    1. Flota  2. Round Robin (1v1 grupos + segmentos)  3. Equipos  4. Medal Race
// ============================================================

const MULTI_SEG_NAMES = ['Ganadores', 'Meh', 'Perros', 'Muertos'];
const MULTI_SEG_COLORS = ['#B8860B', '#1A6B8A', '#C2410C', '#6B7280'];
const MULTI_TEAM_COLORS = ['#1A6B8A', '#C8880A', '#7C3AED', '#15803D', '#BE123C', '#0F766E', '#9A3412', '#4338CA'];
const SUELTO_MODES = {
  prode: 'Prode (pronostica el ganador de cada regata)',
  prode_marcador: 'Prode con marcador (ganador + suma del ganador)',
  refuerzo: 'Refuerzo rotativo (corre reemplazando a un titular)',
  fijo: 'Puntos fijos (los define la organización)'
};

let multiData = null;            // { config, state }
let currentMultiTab = 'm-general';
let rrViewMode = 'groups';       // 'groups' | 'rounds'
let multiFilter = { rr: '', teams: '' };
let multiRaceCtx = null;         // contexto del modal de carga (flota / medal)
let multiTeamRaceCtx = null;     // contexto del modal de regata por equipos

function isMultiChamp(c) { return !!c && c.format_type === 'multi'; }

function multiDefaultConfig() {
  return {
    phases: { fleet: true, rr: true, teams: true, medal: true },
    fleetRaces: 2,
    weights: { fleet: 1, rr: 2, teams: 1, medal: 2 },
    groupSize: 4,
    teamSize: 3,
    teamLegs: 2,
    medalSize: 8,
    sueltoMode: 'prode',
    sueltoPick: 'ultimo',
    sueltoManual: []
  };
}

function multiEmptyState() {
  return {
    fleet: { races: [] },
    rr: { seeds: null, byes: [], groups: [], segments: null, matches: [] },
    teams: { teams: null, sueltos: [], races: [], fixedPts: {} },
    medal: { qualifiers: null, results: null },
    adjustments: { fleet: [], rr: [], teams: [], medal: [] }
  };
}

function multiNormalize(row) {
  const def = multiDefaultConfig();
  const cfg = Object.assign({}, def, (row && row.config) || {});
  cfg.phases = Object.assign({}, def.phases, cfg.phases || {});
  cfg.weights = Object.assign({}, def.weights, cfg.weights || {});
  const st = Object.assign(multiEmptyState(), (row && row.state) || {});
  const empty = multiEmptyState();
  ['fleet', 'rr', 'teams', 'medal', 'adjustments'].forEach(k => { st[k] = Object.assign({}, empty[k], st[k] || {}); });
  return { config: cfg, state: st };
}

async function loadMultiData() {
  const { data } = await db.from('multi_formats').select('*').eq('championship_id', currentChampId).maybeSingle();
  multiData = multiNormalize(data);
}

async function saveMultiData() {
  const { error } = await db.from('multi_formats').upsert({
    championship_id: currentChampId,
    config: multiData.config,
    state: multiData.state,
    updated_at: new Date().toISOString()
  }, { onConflict: 'championship_id' });
  if (error) { showToast('Error al guardar: ' + error.message, 'error'); return false; }
  return true;
}

function mUid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

// ---------- Ajustes de puntos por modalidad ----------
// Cada ajuste vive en una sola fase y solo cambia los puntos de esa fase:
//  · Flota: se suma al total de regatas de flota (puede cambiar el puesto de la flota)
//  · Round Robin / Equipos / Medal: se suma a los puntos que esa fase aporta al general
const M_ADJ_PHASES = { fleet: 'Flota', rr: 'Round Robin', teams: 'Equipos', medal: 'Medal Race' };
function mFmt(v) { return Math.round(Number(v) * 10) / 10; }
function mAdjList(state, phase) { return ((state && state.adjustments) || {})[phase] || []; }
function mAdjSum(state, phase, pid) {
  return mFmt(mAdjList(state, phase).filter(a => a.pid === pid).reduce((t, a) => t + Number(a.points || 0), 0));
}

// ============================================================
//  CÁLCULO (funciones puras: sirven para la vista, las tarjetas,
//  el anual y las estadísticas)
// ============================================================

// Fixture todos contra todos (método del círculo). null = descansa.
function mRoundRobinPairs(ids) {
  const arr = [...ids];
  if (arr.length % 2) arr.push(null);
  const m = arr.length;
  const rounds = [];
  for (let r = 0; r < m - 1; r++) {
    const pairs = [];
    for (let i = 0; i < m / 2; i++) pairs.push([arr[i], arr[m - 1 - i]]);
    rounds.push(pairs);
    arr.splice(1, 0, arr.pop());
  }
  return rounds;
}

// Reparto en serpiente: 1-2-3, 3-2-1, 1-2-3...
function mSnake(list, buckets) {
  const out = Array.from({ length: buckets }, () => []);
  list.forEach((id, i) => {
    const cycle = Math.floor(i / buckets), pos = i % buckets;
    out[cycle % 2 === 0 ? pos : buckets - 1 - pos].push(id);
  });
  return out;
}

// Puntaje de una regata de flota/medal cargada por puestos de llegada.
// Penalizados = N+1. Los limpios suben un lugar por cada penalizado que llegó adelante.
function mScoreSlots(slots, n) {
  const penSlots = slots.filter(s => s.status).map(s => s.slot);
  const out = {};
  slots.forEach(s => {
    if (s.status) out[s.pid] = { slot: s.slot, status: s.status, pts: n + 1 };
    else out[s.pid] = { slot: s.slot, status: null, pts: s.slot - penSlots.filter(p => p < s.slot).length };
  });
  return out;
}

function mFleet(config, state, pilots) {
  const n = pilots.length;
  const races = (state.fleet.races || []).slice().sort((a, b) => a.num - b.num);
  const rows = pilots.map((p, idx) => {
    const per = races.map(r => (r.results && r.results[p.id]) ? r.results[p.id] : { status: 'DNS', pts: n + 1, slot: null });
    const adj = mAdjSum(state, 'fleet', p.id);
    return { pid: p.id, per, adj, raw: per.reduce((a, x) => a + x.pts, 0), total: mFmt(per.reduce((a, x) => a + x.pts, 0) + adj), seed: idx };
  });
  rows.sort((a, b) => {
    if (a.total !== b.total) return a.total - b.total;
    for (let i = races.length - 1; i >= 0; i--) {   // desempate: mejor en la última regata, después la anterior...
      if (a.per[i].pts !== b.per[i].pts) return a.per[i].pts - b.per[i].pts;
    }
    return a.seed - b.seed;
  });
  const pos = {};
  const totals = {};
  rows.forEach((r, i) => { pos[r.pid] = i + 1; totals[r.pid] = r.total; });
  return { races, rows, pos, totals, started: races.length > 0, complete: races.length >= config.fleetRaces };
}

// Tabla de un grupo / segmento del 1v1
function mStandings(ids, matches) {
  const wins = {}, losses = {}, played = {};
  ids.forEach(id => { wins[id] = 0; losses[id] = 0; played[id] = 0; });
  const inSet = new Set(ids);
  matches.forEach(m => {
    if (!m.winner || !inSet.has(m.a) || !inSet.has(m.b)) return;
    played[m.a]++; played[m.b]++;
    wins[m.winner]++;
    losses[m.winner === m.a ? m.b : m.a]++;
  });
  const baseDone = matches.filter(m => !m.tb).every(m => m.winner);
  const tbDone = matches.filter(m => m.tb).every(m => m.winner);
  const ties = [];

  const sortBlock = (block, depth) => {
    if (block.length < 2) return block;
    const sub = new Set(block);
    const mini = {};
    block.forEach(id => { mini[id] = 0; });
    matches.forEach(m => { if (m.winner && sub.has(m.a) && sub.has(m.b)) mini[m.winner]++; });
    const sorted = [...block].sort((a, b) => mini[b] - mini[a] || ids.indexOf(a) - ids.indexOf(b));
    const out = [];
    let i = 0;
    while (i < sorted.length) {
      let j = i;
      while (j + 1 < sorted.length && mini[sorted[j + 1]] === mini[sorted[i]]) j++;
      const tied = sorted.slice(i, j + 1);
      if (tied.length > 1) {
        if (tied.length < block.length && depth < 3) out.push(...sortBlock(tied, depth + 1));
        else { out.push(...tied); if (baseDone && tbDone) ties.push(tied); }
      } else out.push(tied[0]);
      i = j + 1;
    }
    return out;
  };

  const byWins = [...ids].sort((a, b) => wins[b] - wins[a] || ids.indexOf(a) - ids.indexOf(b));
  const order = [];
  let i = 0;
  while (i < byWins.length) {
    let j = i;
    while (j + 1 < byWins.length && wins[byWins[j + 1]] === wins[byWins[i]]) j++;
    order.push(...sortBlock(byWins.slice(i, j + 1), 0));
    i = j + 1;
  }
  const total = matches.length;
  const done = matches.filter(m => m.winner).length;
  return { order, wins, losses, played, ties, complete: baseDone && tbDone && total > 0, total, done };
}

function mRR(config, state) {
  const rr = state.rr;
  const matches = rr.matches || [];
  const groups = (rr.groups || []).map((ids, gi) => {
    const key = 'G' + (gi + 1);
    const ms = matches.filter(m => m.key === key);
    return { key, label: 'Grupo ' + (gi + 1), ids, matches: ms, st: mStandings(ids, ms) };
  });
  const stageAGenerated = groups.length > 0;
  const stageAComplete = stageAGenerated && groups.every(g => g.st.complete);
  const segments = (rr.segments || []).map((ids, si) => {
    const key = 'S' + (si + 1);
    const ms = matches.filter(m => m.key === key);
    return {
      key, idx: si, label: MULTI_SEG_NAMES[si] || ('Segmento ' + (si + 1)),
      color: MULTI_SEG_COLORS[si] || '#4A6080', ids, matches: ms, st: mStandings(ids, ms)
    };
  });
  const stageBGenerated = segments.length > 0;
  const stageBComplete = stageBGenerated && segments.every(s => s.st.complete);
  const pos = {}, segOf = {};
  let order = [];
  if (stageBGenerated) {
    segments.forEach(s => s.st.order.forEach(id => { order.push(id); segOf[id] = s; }));
    order.forEach((id, i) => { pos[id] = i + 1; });
  }
  let first = 1;
  segments.forEach(s => { s.firstPos = first; s.lastPos = first + s.ids.length - 1; first += s.ids.length; });
  return {
    groups, segments, byes: rr.byes || [], matches,
    stageAGenerated, stageAComplete, stageBGenerated, stageBComplete,
    pos: stageBComplete ? pos : {}, provisionalPos: pos, segOf, complete: stageBComplete
  };
}

function mTeamRaceResult(race, teamMembers) {
  if (!race.order || !race.order.length) return null;
  const t1 = new Set(teamMembers[race.t1] || []);
  const t2 = new Set(teamMembers[race.t2] || []);
  const ref = race.refuerzo || {};
  Object.keys(ref).forEach(sid => {
    if (ref[sid] && ref[sid].team === race.t1) t1.add(sid);
    if (ref[sid] && ref[sid].team === race.t2) t2.add(sid);
  });
  let s1 = 0, s2 = 0, first = null;
  race.order.forEach((pid, i) => {
    if (t1.has(pid)) { s1 += i + 1; if (first === null) first = race.t1; }
    else if (t2.has(pid)) { s2 += i + 1; if (first === null) first = race.t2; }
  });
  let winner;
  if (s1 < s2) winner = race.t1;
  else if (s2 < s1) winner = race.t2;
  else winner = first === race.t1 ? race.t2 : race.t1; // empate: gana el que NO tuvo el 1º
  return { s1, s2, winner, loser: winner === race.t1 ? race.t2 : race.t1 };
}

function mTeams(config, state) {
  const ts = config.teamSize;
  const teams = state.teams.teams;
  if (!teams) return { generated: false, teams: [], sueltos: [], races: [], complete: false, teamPts: {}, sueltoInfo: {}, ptsByPilot: {}, played: 0 };
  const races = state.teams.races || [];
  const recs = teams.map((m, i) => ({ idx: i, members: m, wins: 0, losses: 0, played: 0, sum: 0 }));
  const h2h = {};
  const results = {};
  races.forEach(r => {
    const res = mTeamRaceResult(r, teams);
    results[r.id] = res;
    if (!res) return;
    const a = recs[r.t1], b = recs[r.t2];
    a.played++; b.played++; a.sum += res.s1; b.sum += res.s2;
    recs[res.winner].wins++; recs[res.loser].losses++;
    h2h[res.winner + '-' + res.loser] = (h2h[res.winner + '-' + res.loser] || 0) + 1;
  });
  const sorted = [...recs].sort((a, b) => b.wins - a.wins || a.idx - b.idx);
  const final = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].wins === sorted[i].wins) j++;
    const block = sorted.slice(i, j + 1);
    const mini = {};
    block.forEach(t => { mini[t.idx] = block.reduce((acc, o) => acc + (h2h[t.idx + '-' + o.idx] || 0), 0); });
    block.sort((a, b) => mini[b.idx] - mini[a.idx] || a.sum - b.sum || a.idx - b.idx);
    final.push(...block);
    i = j + 1;
  }
  const ptsForRank = r => ts * r - Math.floor(ts / 2);
  final.forEach((t, k) => { t.rank = k + 1; t.pts = ptsForRank(k + 1); t.pct = t.played ? t.wins / t.played : 0; });
  const teamPts = {};
  recs.forEach(t => { teamPts[t.idx] = t.pts; });
  const played = races.filter(r => results[r.id]).length;
  const complete = races.length > 0 && played === races.length;
  const lastPts = ptsForRank(teams.length);

  const sueltoInfo = {};
  (state.teams.sueltos || []).forEach(sid => {
    const info = { mode: config.sueltoMode, pts: null, detail: '' };
    const done = races.filter(r => results[r.id]);
    if (config.sueltoMode === 'prode' || config.sueltoMode === 'prode_marcador') {
      let got = 0, max = 0, hits = 0;
      done.forEach(r => {
        const res = results[r.id];
        const pred = r.preds ? r.preds[sid] : undefined;
        const ok = pred !== undefined && pred !== null && Number(pred) === res.winner;
        if (ok) hits++;
        if (config.sueltoMode === 'prode') { max += 1; if (ok) got += 1; }
        else {
          max += 2;
          if (ok) {
            got += 1;
            const sp = r.sums ? Number(r.sums[sid]) : NaN;
            const winSum = res.winner === r.t1 ? res.s1 : res.s2;
            if (sp === winSum) got += 1;
          }
        }
      });
      const acc = max ? got / max : 0;
      let pts = lastPts;
      for (const t of final) { if (acc + 1e-9 >= t.pct) { pts = t.pts; break; } }
      info.pts = done.length ? pts : null;
      info.acc = acc; info.hits = hits; info.got = got; info.max = max; info.n = done.length;
      info.detail = done.length ? `${Math.round(acc * 100)}% (${config.sueltoMode === 'prode' ? hits + '/' + done.length + ' aciertos' : got + '/' + max + ' pts de prode'})` : 'Sin regatas corridas';
    } else if (config.sueltoMode === 'refuerzo') {
      const ran = done.filter(r => r.refuerzo && r.refuerzo[sid] && r.refuerzo[sid].team !== undefined && r.refuerzo[sid].team !== null && r.refuerzo[sid].team !== '');
      if (ran.length) {
        const avg = ran.reduce((a, r) => a + teamPts[Number(r.refuerzo[sid].team)], 0) / ran.length;
        info.pts = Math.round(avg * 10) / 10;
      } else info.pts = done.length ? lastPts : null;
      info.detail = `Corrió ${ran.length} regata(s) como refuerzo`;
    } else {
      const v = state.teams.fixedPts ? state.teams.fixedPts[sid] : undefined;
      info.pts = (v === undefined || v === null || v === '') ? null : Number(v);
      info.detail = info.pts === null ? 'Puntos sin definir' : 'Puntos fijados por la organización';
    }
    sueltoInfo[sid] = info;
  });

  const ptsByPilot = {};
  if (played > 0) {
    teams.forEach((m, ti) => m.forEach(pid => { ptsByPilot[pid] = teamPts[ti]; }));
    Object.keys(sueltoInfo).forEach(sid => { if (sueltoInfo[sid].pts !== null) ptsByPilot[sid] = sueltoInfo[sid].pts; });
  }
  return { generated: true, teams: recs, ranking: final, sueltos: state.teams.sueltos || [], races, results, complete, teamPts, sueltoInfo, ptsByPilot, played };
}

// Ranking general completo
function computeMulti(config, state, pilots) {
  const ph = config.phases, w = config.weights;
  const fleet = mFleet(config, state, pilots);
  const rr = mRR(config, state);
  const teams = mTeams(config, state);
  const seedOrder = pilots.map(p => p.id);

  const rows = pilots.map(p => {
    const r = { pilot: p, pid: p.id };
    r.fleetPos = ph.fleet && fleet.started ? fleet.pos[p.id] : null;
    // La flota aporta al general los puntos de sus regatas (con ajustes), no el puesto en la fase
    r.fleetPts = r.fleetPos ? mFmt(fleet.totals[p.id] * w.fleet) : 0;
    r.rrPos = ph.rr ? (rr.complete ? rr.pos[p.id] : null) : null;
    r.rrProv = ph.rr && rr.stageBGenerated ? rr.provisionalPos[p.id] : null;
    r.rrAdj = ph.rr ? mAdjSum(state, 'rr', p.id) : 0;
    r.rrPts = mFmt((r.rrPos ? r.rrPos * w.rr : 0) + r.rrAdj);
    r.preEq = mFmt(r.fleetPts + r.rrPts);
    return r;
  });
  const tieKey = (a, b) => (a.rrPos || 999) - (b.rrPos || 999) || (a.fleetPos || 999) - (b.fleetPos || 999) || seedOrder.indexOf(a.pid) - seedOrder.indexOf(b.pid);
  const preEqOrder = [...rows].sort((a, b) => a.preEq - b.preEq || tieKey(a, b)).map(r => r.pid);

  rows.forEach(r => {
    r.teamPtsRaw = ph.teams ? teams.ptsByPilot[r.pid] : undefined;
    r.teamAdj = ph.teams ? mAdjSum(state, 'teams', r.pid) : 0;
    r.teamPts = mFmt(((r.teamPtsRaw !== undefined) ? r.teamPtsRaw * w.teams : 0) + r.teamAdj);
    r.teamIdx = teams.generated ? (state.teams.teams || []).findIndex(m => m.includes(r.pid)) : -1;
    r.isSuelto = teams.generated && teams.sueltos.includes(r.pid);
    r.preMedal = mFmt(r.preEq + r.teamPts);
  });
  const preMedalSorted = [...rows].sort((a, b) => a.preMedal - b.preMedal || tieKey(a, b));
  preMedalSorted.forEach((r, i) => { r.preMedalPos = i + 1; });

  // Medal
  const qualifiers = ph.medal ? (state.medal.qualifiers || preMedalSorted.slice(0, config.medalSize).map(r => r.pid)) : [];
  const medalResults = ph.medal ? state.medal.results : null;
  rows.forEach(r => {
    r.inMedal = qualifiers.includes(r.pid);
    const mr = medalResults && medalResults[r.pid];
    r.medalSlot = mr ? mr.slot : null;
    r.medalStatus = mr ? mr.status : null;
    r.medalRaw = mr ? mr.pts : null;
    r.medalAdj = (ph.medal && r.inMedal) ? mAdjSum(state, 'medal', r.pid) : 0;
    r.medalPts = mFmt((mr ? mr.pts * w.medal : 0) + r.medalAdj);
    r.total = mFmt(r.preMedal + (r.inMedal ? r.medalPts : 0));
  });
  let finalOrder;
  if (medalResults) {
    const medalists = rows.filter(r => r.inMedal).sort((a, b) => a.total - b.total || (a.medalRaw || 999) - (b.medalRaw || 999) || a.preMedalPos - b.preMedalPos);
    const rest = preMedalSorted.filter(r => !r.inMedal);
    finalOrder = [...medalists, ...rest];
  } else finalOrder = preMedalSorted;
  finalOrder.forEach((r, i) => { r.finalPos = i + 1; });

  const anyData = fleet.started || rr.matches.some(m => m.winner) || teams.played > 0 || !!medalResults;
  return { config, state, fleet, rr, teams, rows, preEqOrder, finalOrder, qualifiers, medalDone: !!medalResults, anyData };
}

// Ranking final reducido (para tarjetas, anual y estadísticas)
function multiFinalRanking(row, pilots) {
  if (!row || !pilots || !pilots.length) return [];
  const md = multiNormalize(row);
  const res = computeMulti(md.config, md.state, pilots);
  if (!res.anyData) return [];
  return res.finalOrder.map(r => ({ name: r.pilot.name, position: r.finalPos, total: r.total }));
}

// ============================================================
//  VISTA DEL CAMPEONATO
// ============================================================

function mName(pid) { const p = allPilots.find(x => x.id === pid); return p ? p.name : '?'; }
function mAv(pid) { return avatarHTML(mName(pid)); }
function mPerson(pid, extra) { return `<span style="white-space:nowrap">${mAv(pid)}${esc(mName(pid))}${extra || ''}</span>`; }
function mOrd(n) { return n ? n + 'º' : '—'; }

async function setupMultiView() {
  await loadMultiData();
  document.querySelectorAll('#view-champ .classic-only').forEach(el => el.style.display = 'none');
  document.querySelectorAll('#view-champ .multi-only').forEach(el => el.style.display = '');
  openMultiTab(currentMultiTab || 'm-general');
}

function setupClassicView() {
  document.querySelectorAll('#view-champ .classic-only').forEach(el => el.style.display = '');
  document.querySelectorAll('#view-champ .multi-only').forEach(el => el.style.display = 'none');
}

function openMultiTab(tab) {
  currentMultiTab = tab;
  document.querySelectorAll('#view-champ .tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  document.querySelectorAll('#view-champ .tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  renderMultiTab(tab);
  if (typeof updateHash === 'function') updateHash();
}

function renderMultiTab(tab) {
  if (!multiData) return;
  const calc = computeMulti(multiData.config, multiData.state, allPilots);
  if (tab === 'm-general') renderMultiGeneral(calc);
  else if (tab === 'm-fleet') renderMultiFleet(calc);
  else if (tab === 'm-rr') renderMultiRR(calc);
  else if (tab === 'm-teams') renderMultiTeams(calc);
  else if (tab === 'm-medal') renderMultiMedal(calc);
  else if (tab === 'toa') renderToaTab();
  else if (tab === 'protests') renderProtestsTab();
  // Ocultar pestañas de fases desactivadas
  const ph = multiData.config.phases;
  const map = { 'm-fleet': ph.fleet, 'm-rr': ph.rr, 'm-teams': ph.teams, 'm-medal': ph.medal };
  Object.keys(map).forEach(k => {
    const b = document.querySelector(`#view-champ .tab[data-tab="${k}"]`);
    if (b) b.style.display = map[k] ? '' : 'none';
  });
}

function mRefresh() { renderMultiTab(currentMultiTab); }

function mPhaseChip(label, state) {
  const map = { done: ['#DCFCE7', '#166534', 'Terminada'], live: ['#FEF3C7', '#92400E', 'En curso'], todo: ['#F1F5F9', '#64748B', 'Pendiente'], off: ['#F1F5F9', '#94A3B8', 'No se corre'] };
  const [bg, fg, txt] = map[state];
  return `<div class="m-phase-chip" style="background:${bg};color:${fg}"><span class="m-phase-name">${label}</span><span>${txt}</span></div>`;
}

function mPhaseStates(calc) {
  const ph = calc.config.phases;
  return {
    fleet: !ph.fleet ? 'off' : calc.fleet.complete ? 'done' : calc.fleet.started ? 'live' : 'todo',
    rr: !ph.rr ? 'off' : calc.rr.complete ? 'done' : calc.rr.stageAGenerated ? 'live' : 'todo',
    teams: !ph.teams ? 'off' : calc.teams.complete ? 'done' : calc.teams.generated ? 'live' : 'todo',
    medal: !ph.medal ? 'off' : calc.medalDone ? 'done' : 'todo'
  };
}

// ---------- Ajustes: piezas de interfaz ----------
function mAdjCell(state, phase, pid) {
  const list = mAdjList(state, phase).filter(a => a.pid === pid);
  const v = mAdjSum(state, phase, pid);
  if (!list.length) return '<td style="color:var(--text-light)">—</td>';
  const tip = list.map(a => (a.points > 0 ? '+' : '') + mFmt(a.points) + ' ' + a.reason).join(' | ');
  return `<td title="${esc(tip)}" style="cursor:help;font-weight:600;color:${v > 0 ? '#991B1B' : v < 0 ? '#166534' : 'var(--text-light)'}">${v > 0 ? '+' : ''}${v}</td>`;
}

function mAdjButton(phase) {
  return currentUser ? `<button class="btn btn-sm" onclick="showMultiAdjModal('${phase}')">Ajustes de puntos (${M_ADJ_PHASES[phase]})</button>` : '';
}

function mAdjSection(state, phase, note) {
  const list = mAdjList(state, phase);
  if (!list.length) return '';
  return `<div class="m-adj-box"><div class="m-adj-title">Ajustes de puntos · ${M_ADJ_PHASES[phase]}</div>
    ${note ? `<div style="font-size:12px;color:var(--text-light);margin-bottom:4px">${note}</div>` : ''}
    ${list.map(a => `<div class="m-adj-row">${mPerson(a.pid)}<span class="m-adj-reason">${esc(a.reason)}</span>
      <strong style="color:${a.points > 0 ? '#991B1B' : '#166534'}">${a.points > 0 ? '+' : ''}${mFmt(a.points)}</strong></div>`).join('')}
  </div>`;
}

// ---------- GENERAL ----------
function renderMultiGeneral(calc) {
  const el = document.getElementById('m-general-container');
  const ph = calc.config.phases, w = calc.config.weights;
  const ps = mPhaseStates(calc);
  if (!allPilots.length) { el.innerHTML = '<div class="empty-state"><p>Agregá participantes para empezar.</p></div>'; return; }

  const medals = ['🥇', '🥈', '🥉'];
  const rows = calc.finalOrder.map(r => {
    const posLabel = r.finalPos <= 3 && calc.anyData ? medals[r.finalPos - 1] : r.finalPos + 'º';
    const teamTag = r.teamIdx >= 0 ? `<span class="m-team-dot" style="background:${MULTI_TEAM_COLORS[r.teamIdx % MULTI_TEAM_COLORS.length]}" title="Equipo ${r.teamIdx + 1}">E${r.teamIdx + 1}</span>` : (r.isSuelto ? '<span class="m-team-dot" style="background:#94A3B8">S</span>' : '');
    const medalCell = r.medalStatus ? `<span class="cell-dns">${r.medalStatus}</span>` : (r.medalSlot ? r.medalRaw : (r.inMedal ? '<span style="color:var(--accent-dark);font-size:11px">clasif.</span>' : '—'));
    return `<tr${r.inMedal && calc.medalDone ? ' class="m-row-medal"' : ''}>
      <td><span class="pos-medal ${r.finalPos <= 3 ? 'pos-' + r.finalPos : ''}">${posLabel}</span></td>
      <td style="text-align:left;white-space:nowrap">${avatarHTML(r.pilot.name)}${esc(r.pilot.name)} ${teamTag}</td>
      ${ph.fleet ? `<td>${mOrd(r.fleetPos)}</td><td class="pts-gross">${r.fleetPos ? r.fleetPts : '—'}</td>` : ''}
      ${ph.rr ? `<td>${r.rrPos ? mOrd(r.rrPos) : (r.rrProv ? `<span style="color:var(--text-light)">${r.rrProv}º*</span>` : '—')}</td><td class="pts-gross">${r.rrPos || r.rrAdj ? r.rrPts : '—'}</td>` : ''}
      ${ph.teams ? `<td class="pts-gross">${r.teamPtsRaw !== undefined || r.teamAdj ? r.teamPts : '—'}</td>` : ''}
      ${(ph.teams || ph.medal) ? `<td style="font-weight:500">${r.preMedal}</td>` : ''}
      ${ph.medal ? `<td>${medalCell}</td>` : ''}
      <td class="pts-net">${r.total}</td>
    </tr>`;
  }).join('');

  const champTeam = calc.teams.generated && calc.teams.complete ? calc.teams.ranking[0] : null;

  el.innerHTML = `
    <div class="m-phases">
      ${mPhaseChip('1 · Flota', ps.fleet)}${mPhaseChip('2 · Round Robin', ps.rr)}${mPhaseChip('3 · Equipos', ps.teams)}${mPhaseChip('4 · Medal Race', ps.medal)}
    </div>
    ${champTeam ? `<div class="m-cup">🏆 Copa de Equipos: <strong>Equipo ${champTeam.idx + 1}</strong> — ${champTeam.members.map(mName).map(esc).join(', ')}</div>` : ''}
    <div class="results-wrap">
      <table class="results-table">
        <thead><tr>
          <th>Pos</th><th>Participante</th>
          ${ph.fleet ? `<th title="Puesto en la fase de flota">Flota</th><th title="Puntos de las regatas de flota">Pts ×${w.fleet}</th>` : ''}
          ${ph.rr ? `<th title="Puesto final del round robin">1v1</th><th>Pts ×${w.rr}</th>` : ''}
          ${ph.teams ? `<th title="Puntos de la fase de equipos">Equipos ×${w.teams}</th>` : ''}
          ${(ph.teams || ph.medal) ? '<th title="Ranking que define quién entra a la medal">Pre-medal</th>' : ''}
          ${ph.medal ? `<th title="Puesto en la medal race (×${w.medal})">Medal</th>` : ''}
          <th>Total</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="table-legend">
      Bajo puntaje: gana el que suma menos ·
      ${ph.fleet ? `Flota = puntos de las regatas de flota ×${w.fleet} · ` : ''}
      ${ph.rr ? `1v1 = puesto final ×${w.rr} (* provisorio) · ` : ''}
      ${ph.teams ? `Equipos = ${calc.config.teamSize}×puesto del equipo − ${Math.floor(calc.config.teamSize / 2)} · ` : ''}
      ${ph.medal ? `Medal = puesto ×${w.medal}, los ${calc.config.medalSize} que la corren quedan arriba del resto` : ''}
    </div>`;
}

// ---------- FLOTA ----------
function renderMultiFleet(calc) {
  const el = document.getElementById('m-fleet-container');
  const f = calc.fleet, cfg = calc.config;
  const n = allPilots.length;
  const raceNums = Array.from({ length: cfg.fleetRaces }, (_, i) => i + 1);
  const adminBar = currentUser ? `<div class="m-admin-bar">
      ${raceNums.map(k => `<button class="btn btn-sm ${f.races.find(r => r.num === k) ? '' : 'btn-accent'}" onclick="showMultiRaceModal('fleet',${k})">${f.races.find(r => r.num === k) ? 'Editar' : 'Cargar'} regata ${k}</button>`).join('')}
      ${mAdjButton('fleet')}
    </div>` : '';
  const hasAdj = mAdjList(calc.state, 'fleet').length > 0;
  if (!allPilots.length) { el.innerHTML = '<div class="empty-state"><p>Agregá participantes.</p></div>'; return; }
  const rows = f.rows.map((r, i) => `<tr>
      <td><span class="pos-medal">${i + 1}º</span></td>
      <td style="text-align:left">${mPerson(r.pid)}</td>
      ${raceNums.map(k => {
        const idx = f.races.findIndex(x => x.num === k);
        if (idx < 0) return '<td style="color:var(--text-light)">—</td>';
        const x = r.per[idx];
        return `<td>${x.status ? `<span class="m-pen">${x.status}<sup>${x.pts}</sup></span>` : x.pts}</td>`;
      }).join('')}
      ${hasAdj ? mAdjCell(calc.state, 'fleet', r.pid) : ''}
      <td class="pts-net">${f.started || r.adj ? r.total : '—'}</td>
    </tr>`).join('');
  el.innerHTML = `${adminBar}
    <div class="info-box" style="margin-bottom:1rem">${cfg.fleetRaces} regata(s) con todos juntos, sin descarte. Puntos = puesto de llegada; DNF/DNS/DSQ = ${n + 1}. Desempate: mejor resultado en la última regata. El total de la flota suma al general ×${cfg.weights.fleet}. ${cfg.phases.rr ? 'Con este ranking se arman los grupos del 1v1.' : ''}</div>
    <div class="results-wrap"><table class="results-table">
      <thead><tr><th>Pos</th><th>Participante</th>${raceNums.map(k => `<th>R${k}</th>`).join('')}${hasAdj ? '<th title="Ajustes de puntos de la flota">ADJ</th>' : ''}<th>Total</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${mAdjSection(calc.state, 'fleet', 'Se suman al total de la flota, así que pueden cambiar el puesto en la fase.')}`;
}

// ---------- ROUND ROBIN ----------
function mMatchRow(m, opts) {
  opts = opts || {};
  const filter = multiFilter.rr;
  const hl = filter && (m.a === filter || m.b === filter);
  const side = (pid) => {
    const won = m.winner === pid, lost = m.winner && m.winner !== pid;
    const cls = won ? 'm-side won' : lost ? 'm-side lost' : 'm-side';
    const inner = `${mAv(pid)}<span>${esc(mName(pid))}</span>${won ? ' <span class="m-trophy">✔</span>' : ''}`;
    return currentUser
      ? `<button class="${cls} m-clickable" onclick="mSetMatchWinner('${m.id}','${pid}')" title="Marcar ganador">${inner}</button>`
      : `<span class="${cls}">${inner}</span>`;
  };
  return `<div class="m-match${hl ? ' m-hl' : ''}">
      ${opts.showKey ? `<span class="m-match-key">${opts.keyLabel}</span>` : ''}
      ${side(m.a)}<span class="m-vs">vs</span>${side(m.b)}
      ${!m.winner ? '<span class="m-pending">pendiente</span>' : ''}
    </div>`;
}

function mStandingTable(ids, st, opts, matches) {
  opts = opts || {};
  matches = matches || [];
  return `<table class="m-mini-table">
    <thead><tr><th>#</th><th style="text-align:left">Participante</th><th title="Victorias">V</th><th title="Derrotas">D</th><th title="Corridas">PJ</th></tr></thead>
    <tbody>${st.order.map((id, i) => {
      const per = matches.filter(m => m.a === id || m.b === id).length || Math.max(0, ids.length - 1);
      const hl = multiFilter.rr && multiFilter.rr === id;
      return `<tr${hl ? ' class="m-hl"' : ''}><td>${opts.firstPos ? opts.firstPos + i : i + 1}</td><td style="text-align:left">${mPerson(id)}</td><td style="font-weight:600">${st.wins[id]}</td><td>${st.losses[id]}</td><td style="color:var(--text-light)">${st.played[id]}/${per}</td></tr>`;
    }).join('')}</tbody></table>`;
}

function mRoundsBlock(matches, keyLabelFn) {
  const rounds = {};
  matches.forEach(m => { const k = m.tb ? 'D' + m.round : m.round; (rounds[k] = rounds[k] || []).push(m); });
  return Object.keys(rounds).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })).map(k =>
    `<div class="m-round"><div class="m-round-label">${String(k).startsWith('D') ? 'Desempate ' + String(k).slice(1) : 'Ronda ' + k}</div>
      ${rounds[k].map(m => mMatchRow(m, keyLabelFn ? { showKey: true, keyLabel: keyLabelFn(m) } : {})).join('')}</div>`).join('');
}

function mTieWarning(unit) {
  if (!unit.st.ties.length) return '';
  return unit.st.ties.map(t => `<div class="m-warn">Empate técnico entre ${t.map(mName).map(esc).join(', ')}.
      ${currentUser ? `<button class="btn btn-sm" onclick="mAddTiebreak('${unit.key}','${t.join(',')}')">Generar desempate</button>` : 'Se vuelven a correr los matches entre ellos.'}</div>`).join('');
}

function renderMultiRR(calc) {
  const el = document.getElementById('m-rr-container');
  const rr = calc.rr, cfg = calc.config;
  const n = allPilots.length;
  if (n < cfg.groupSize) { el.innerHTML = `<div class="empty-state"><p>Hacen falta al menos ${cfg.groupSize} participantes.</p></div>`; return; }

  const aDone = rr.groups.reduce((a, g) => a + g.st.done, 0), aTot = rr.groups.reduce((a, g) => a + g.st.total, 0);
  const bDone = rr.segments.reduce((a, s) => a + s.st.done, 0), bTot = rr.segments.reduce((a, s) => a + s.st.total, 0);

  let admin = '';
  if (currentUser) {
    admin = `<div class="m-admin-bar">
      <button class="btn btn-sm ${rr.stageAGenerated ? '' : 'btn-accent'}" onclick="mGenerateGroups()">${rr.stageAGenerated ? 'Regenerar grupos' : 'Armar grupos'}</button>
      <button class="btn btn-sm ${rr.stageAComplete && !rr.stageBGenerated ? 'btn-accent' : ''}" onclick="mGenerateSegments()" ${rr.stageAGenerated ? '' : 'disabled'}>${rr.stageBGenerated ? 'Regenerar segmentos' : 'Armar segmentos'}</button>
      ${mAdjButton('rr')}
      <span style="font-size:12px;color:var(--text-light)">Tocá el nombre del ganador en cada match para cargarlo.</span>
    </div>`;
  }

  if (!rr.stageAGenerated) {
    el.innerHTML = admin + `<div class="empty-state"><p>Los grupos todavía no se armaron.${cfg.phases.fleet ? ' Se arman con el ranking de la Flota.' : ''}</p></div>` + mAdjSection(calc.state, 'rr', 'Se suman a los puntos que el 1v1 aporta al general. No cambian victorias ni el orden del 1v1.');
    return;
  }

  const stepper = `<div class="m-stepper">
      <div class="m-step ${rr.stageAComplete ? 'done' : 'live'}"><span class="m-step-num">A</span><div><div class="m-step-title">Grupos de ${cfg.groupSize}</div><div class="m-step-sub">${aDone}/${aTot} matches</div></div></div>
      <div class="m-step-line"></div>
      <div class="m-step ${rr.stageBComplete ? 'done' : rr.stageBGenerated ? 'live' : ''}"><span class="m-step-num">B</span><div><div class="m-step-title">Segmentos</div><div class="m-step-sub">${rr.stageBGenerated ? bDone + '/' + bTot + ' matches' : 'Se arman al terminar los grupos'}</div></div></div>
    </div>`;

  const opts = [...allPilots].sort((a, b) => a.name.localeCompare(b.name)).map(p => `<option value="${p.id}" ${multiFilter.rr === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  const toolbar = `<div class="m-toolbar">
      <div class="m-seg-toggle">
        <button class="${rrViewMode === 'groups' ? 'on' : ''}" onclick="rrViewMode='groups';mRefresh()">Por grupo</button>
        <button class="${rrViewMode === 'rounds' ? 'on' : ''}" onclick="rrViewMode='rounds';mRefresh()">Por ronda</button>
      </div>
      <div class="field" style="margin:0;min-width:220px"><select onchange="multiFilter.rr=this.value;mRefresh()"><option value="">Ver las regatas de… (todos)</option>${opts}</select></div>
    </div>`;

  // Panel del participante elegido
  let personPanel = '';
  if (multiFilter.rr) {
    const pid = multiFilter.rr;
    const mine = rr.matches.filter(m => m.a === pid || m.b === pid);
    const wins = mine.filter(m => m.winner === pid).length;
    const done = mine.filter(m => m.winner).length;
    const unitLabel = m => { const g = rr.groups.find(x => x.key === m.key); const s = rr.segments.find(x => x.key === m.key); return g ? g.label : s ? s.label : m.key; };
    const isBye = rr.byes.includes(pid);
    const group = rr.groups.find(g => g.ids.includes(pid));
    const seg = rr.segments.find(s => s.ids.includes(pid));
    personPanel = `<div class="m-person-panel">
      <div class="m-person-head">${mAv(pid)}<strong>${esc(mName(pid))}</strong>
        <span class="badge badge-sea">${isBye ? 'Pasó directo a Ganadores' : group ? group.label : ''}</span>
        ${seg ? `<span class="badge" style="background:${seg.color}22;color:${seg.color}">${seg.label}</span>` : ''}
        <span style="margin-left:auto;font-size:13px;color:var(--text-mid)">Corrió <strong>${done}</strong> de ${mine.length} · Ganó <strong>${wins}</strong></span>
      </div>
      <table class="m-mini-table"><thead><tr><th>Etapa</th><th>Ronda</th><th style="text-align:left">Rival</th><th>Resultado</th></tr></thead><tbody>
        ${mine.map(m => { const rival = m.a === pid ? m.b : m.a; return `<tr><td>${unitLabel(m)}</td><td>${m.tb ? 'Desempate' : m.round}</td><td style="text-align:left">${mPerson(rival)}</td><td>${!m.winner ? '<span class="m-pending">Le toca correr</span>' : m.winner === pid ? '<span style="color:#166534;font-weight:600">Ganó</span>' : '<span style="color:#991B1B">Perdió</span>'}</td></tr>`; }).join('') || '<tr><td colspan="4" style="color:var(--text-light)">Sin matches todavía</td></tr>'}
      </tbody></table></div>`;
  }

  let body = '';
  if (rrViewMode === 'groups') {
    const byesCard = rr.byes.length ? `<div class="m-card m-card-bye">
        <div class="m-card-head" style="background:${MULTI_SEG_COLORS[0]}"><span>Pasa directo</span><span class="m-card-sub">a Ganadores</span></div>
        <div style="padding:.75rem 1rem">${rr.byes.map(id => `<div style="padding:4px 0">${mPerson(id)}</div>`).join('')}
        <div style="font-size:12px;color:var(--text-light);margin-top:6px">No corre la etapa A; mientras tanto hace de juez.</div></div></div>` : '';
    const groupCards = rr.groups.map(g => `<div class="m-card">
        <div class="m-card-head"><span>${g.label}</span><span class="m-card-sub">${g.st.done}/${g.st.total} matches</span></div>
        <div class="m-card-body">${mStandingTable(g.ids, g.st, {}, g.matches)}${mTieWarning(g)}${mRoundsBlock(g.matches)}</div></div>`).join('');
    body += `<h3 class="m-h3">Etapa A · Grupos</h3><div class="m-grid">${byesCard}${groupCards}</div>`;
    if (rr.stageBGenerated) {
      const segCards = rr.segments.map(s => `<div class="m-card">
          <div class="m-card-head" style="background:${s.color}"><span>${s.label}</span><span class="m-card-sub">Puestos ${s.firstPos}º a ${s.lastPos}º</span></div>
          <div class="m-card-body">${mStandingTable(s.ids, s.st, { firstPos: s.firstPos }, s.matches)}${mTieWarning(s)}${mRoundsBlock(s.matches)}</div></div>`).join('');
      body += `<h3 class="m-h3">Etapa B · Segmentos</h3><div class="m-grid">${segCards}</div>`;
    } else if (rr.stageAComplete) {
      body += `<div class="info-box" style="margin-top:1rem">Etapa A terminada. ${currentUser ? 'Tocá "Armar segmentos" para pasar a la etapa B.' : 'En breve se arman los segmentos.'}</div>`;
    }
  } else {
    const allUnits = [...rr.groups, ...rr.segments];
    const stages = [{ label: 'Etapa A · Grupos', units: rr.groups }, { label: 'Etapa B · Segmentos', units: rr.segments }];
    stages.forEach(stg => {
      if (!stg.units.length) return;
      const ms = stg.units.flatMap(u => u.matches);
      body += `<h3 class="m-h3">${stg.label}</h3><div class="m-card"><div class="m-card-body">${mRoundsBlock(ms, m => (allUnits.find(u => u.key === m.key) || {}).label || m.key)}</div></div>`;
    });
  }

  // Ranking final del 1v1
  let final = '';
  if (rr.stageBGenerated) {
    const w = cfg.weights.rr;
    final = `<h3 class="m-h3">Orden del 1v1 ${rr.complete ? '' : '<span style="font-size:13px;color:var(--text-light);font-weight:400">(provisorio)</span>'}</h3>
      <div class="results-wrap"><table class="results-table"><thead><tr><th>Pos</th><th>Participante</th><th>Segmento</th><th>Victorias</th><th>Pts (×${w})</th><th title="Ajustes de puntos del round robin">ADJ</th><th>Pts al general</th></tr></thead><tbody>
      ${Object.keys(rr.provisionalPos).sort((a, b) => rr.provisionalPos[a] - rr.provisionalPos[b]).map(pid => {
        const s = rr.segOf[pid];
        const g = rr.groups.find(x => x.ids.includes(pid));
        const totW = (g ? g.st.wins[pid] : 0) + (s ? s.st.wins[pid] : 0);
        return `<tr><td>${rr.provisionalPos[pid]}º</td><td style="text-align:left">${mPerson(pid)}</td><td><span class="badge" style="background:${s.color}22;color:${s.color}">${s.label}</span></td><td>${totW}</td><td class="pts-gross">${rr.provisionalPos[pid] * w}</td>${mAdjCell(calc.state, 'rr', pid)}<td class="pts-net">${mFmt(rr.provisionalPos[pid] * w + mAdjSum(calc.state, 'rr', pid))}</td></tr>`;
      }).join('')}
      </tbody></table></div>`;
  }

  el.innerHTML = admin + stepper + toolbar + personPanel + body + final +
    mAdjSection(calc.state, 'rr', 'Se suman a los puntos que el 1v1 aporta al general. No cambian victorias ni el orden del 1v1.');
}

// ---------- EQUIPOS ----------
function renderMultiTeams(calc) {
  const el = document.getElementById('m-teams-container');
  const t = calc.teams, cfg = calc.config;
  let admin = '';
  if (currentUser) {
    admin = `<div class="m-admin-bar">
      <button class="btn btn-sm ${t.generated ? '' : 'btn-accent'}" onclick="mGenerateTeams()">${t.generated ? 'Rearmar equipos' : 'Armar equipos'}</button>
      ${t.generated && t.sueltos.length && cfg.sueltoMode === 'fijo' ? `<button class="btn btn-sm" onclick="mSetFixedPts()">Puntos del suelto</button>` : ''}
      ${mAdjButton('teams')}
    </div>`;
  }
  if (!t.generated) {
    const n = allPilots.length, T = Math.floor(n / cfg.teamSize), s = n - T * cfg.teamSize;
    el.innerHTML = admin + `<div class="empty-state"><p>Los equipos todavía no se armaron. Con ${n} participantes quedan ${T} equipos de ${cfg.teamSize}${s ? ` y ${s} suelto(s)` : ''}.<br>Se arman en serpiente con el ranking ${cfg.phases.rr ? 'Flota + 1v1' : 'previo'}.</p></div>` + mAdjSection(calc.state, 'teams', 'Se suman a los puntos de la fase de equipos de cada participante.');
    return;
  }
  const teamsArr = calc.state.teams.teams;
  const colorOf = i => MULTI_TEAM_COLORS[i % MULTI_TEAM_COLORS.length];
  const seedOf = pid => calc.preEqOrder.indexOf(pid) + 1;

  const cards = t.ranking.map(tm => `<div class="m-card">
      <div class="m-card-head" style="background:${colorOf(tm.idx)}"><span>Equipo ${tm.idx + 1}</span><span class="m-card-sub">${tm.played ? tm.rank + 'º · ' + tm.pts + ' pts' : 'Sin regatas'}</span></div>
      <div class="m-card-body">
        ${tm.members.map(pid => `<div class="m-member${multiFilter.teams === pid ? ' m-hl' : ''}">${mPerson(pid)}<span class="m-seed">#${seedOf(pid)}</span></div>`).join('')}
        <div class="m-team-stats"><div><strong>${tm.wins}</strong><span>Ganadas</span></div><div><strong>${tm.losses}</strong><span>Perdidas</span></div><div><strong>${tm.played ? Math.round(tm.pct * 100) + '%' : '—'}</strong><span>Efectividad</span></div><div><strong>${tm.sum}</strong><span>Suma</span></div></div>
      </div></div>`).join('');

  const sueltoCards = t.sueltos.map(sid => {
    const info = t.sueltoInfo[sid] || {};
    return `<div class="m-card m-card-bye">
      <div class="m-card-head" style="background:#64748B"><span>Suelto</span><span class="m-card-sub">${info.pts !== null && info.pts !== undefined ? info.pts + ' pts' : 'Sin puntos aún'}</span></div>
      <div class="m-card-body"><div class="m-member">${mPerson(sid)}<span class="m-seed">#${seedOf(sid)}</span></div>
        <div style="font-size:12px;color:var(--text-mid);margin-top:6px">${esc(SUELTO_MODES[cfg.sueltoMode] || '')}</div>
        <div style="font-size:12px;color:var(--text-light)">${esc(info.detail || '')}</div></div></div>`;
  }).join('');

  // Fixture por ronda
  const byRound = {};
  t.races.forEach(r => { (byRound[r.round] = byRound[r.round] || []).push(r); });
  const fixture = Object.keys(byRound).sort((a, b) => a - b).map(rd => `<div class="m-round"><div class="m-round-label">Ronda ${rd}</div>
      ${byRound[rd].map(r => {
        const res = t.results[r.id];
        const f = multiFilter.teams;
        const involved = f && ((teamsArr[r.t1] || []).includes(f) || (teamsArr[r.t2] || []).includes(f) || (r.refuerzo && r.refuerzo[f] && r.refuerzo[f].team !== '' && r.refuerzo[f].team !== undefined) || t.sueltos.includes(f));
        const tag = (ti, s) => `<span class="m-team-pill" style="background:${colorOf(ti)}${res && res.winner !== ti ? '55' : ''}">E${ti + 1}${res ? ' · ' + s : ''}${res && res.winner === ti ? ' ✔' : ''}</span>`;
        const predTxt = t.sueltos.length && (cfg.sueltoMode === 'prode' || cfg.sueltoMode === 'prode_marcador') && r.preds
          ? t.sueltos.map(sid => r.preds[sid] !== undefined && r.preds[sid] !== '' ? `<span class="m-pred" title="Pronóstico de ${esc(mName(sid))}">🔮 E${Number(r.preds[sid]) + 1}${cfg.sueltoMode === 'prode_marcador' && r.sums && r.sums[sid] ? ' (' + r.sums[sid] + ')' : ''}</span>` : '').join('') : '';
        return `<div class="m-match${involved ? ' m-hl' : ''}">
          ${tag(r.t1, res ? res.s1 : '')}<span class="m-vs">vs</span>${tag(r.t2, res ? res.s2 : '')}
          ${res ? `<span class="m-order" title="Orden de llegada">${r.order.map((pid, i) => `<span>${i + 1}. ${esc(mName(pid))}</span>`).join('')}</span>` : '<span class="m-pending">pendiente</span>'}
          ${predTxt}
          ${currentUser ? `<button class="btn btn-sm" style="margin-left:auto" onclick="showMultiTeamRaceModal('${r.id}')">${res ? 'Editar' : 'Cargar'}</button>` : ''}
        </div>`;
      }).join('')}</div>`).join('');

  const opts = [...allPilots].sort((a, b) => a.name.localeCompare(b.name)).map(p => `<option value="${p.id}" ${multiFilter.teams === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');

  // Panel del participante
  let personPanel = '';
  if (multiFilter.teams) {
    const pid = multiFilter.teams;
    const ti = teamsArr.findIndex(m => m.includes(pid));
    const isS = t.sueltos.includes(pid);
    const mine = t.races.filter(r => ti >= 0 ? (r.t1 === ti || r.t2 === ti) : (r.refuerzo && r.refuerzo[pid] && r.refuerzo[pid].team !== '' && r.refuerzo[pid].team !== undefined));
    personPanel = `<div class="m-person-panel"><div class="m-person-head">${mAv(pid)}<strong>${esc(mName(pid))}</strong>
        ${ti >= 0 ? `<span class="m-team-pill" style="background:${colorOf(ti)}">Equipo ${ti + 1}</span>` : isS ? '<span class="badge">Suelto</span>' : ''}
        <span style="margin-left:auto;font-size:13px;color:var(--text-mid)">Corrió ${mine.filter(r => t.results[r.id]).length} de ${mine.length}</span></div>
      <table class="m-mini-table"><thead><tr><th>Ronda</th><th>Regata</th><th>Su puesto</th><th>Resultado</th></tr></thead><tbody>
      ${mine.map(r => { const res = t.results[r.id]; const myTeam = ti >= 0 ? ti : Number(r.refuerzo[pid].team); const p = res ? r.order.indexOf(pid) + 1 : 0;
        return `<tr><td>${r.round}</td><td>E${r.t1 + 1} vs E${r.t2 + 1}</td><td>${res ? (p ? p + 'º' : 'descansó') : '—'}</td><td>${!res ? '<span class="m-pending">Le toca correr</span>' : res.winner === myTeam ? '<span style="color:#166534;font-weight:600">Ganó</span>' : '<span style="color:#991B1B">Perdió</span>'}</td></tr>`; }).join('') || `<tr><td colspan="4" style="color:var(--text-light)">${isS ? 'No corre: suma por ' + esc(SUELTO_MODES[cfg.sueltoMode] || '') : 'Sin regatas'}</td></tr>`}
      </tbody></table></div>`;
  }

  el.innerHTML = admin + `
    <div class="info-box" style="margin-bottom:1rem">Equipos de ${cfg.teamSize} armados en serpiente con el ranking ${cfg.phases.rr ? 'Flota + 1v1' : 'previo'}. ${cfg.teamLegs === 2 ? 'Ida y vuelta' : 'Solo ida'}: cada regata enfrenta a 2 equipos y gana el que suma menos con los puestos de sus barcos. Puesto del equipo por victorias (desempate: enfrentamientos directos y suma total). Puntos al general: ${cfg.teamSize}×puesto − ${Math.floor(cfg.teamSize / 2)}.</div>
    <div class="m-grid">${cards}${sueltoCards}</div>
    ${mTeamsPointsTable(calc)}
    <div class="m-toolbar" style="margin-top:1.25rem">
      <h3 class="m-h3" style="margin:0">Fixture</h3>
      <div class="field" style="margin:0;min-width:220px;margin-left:auto"><select onchange="multiFilter.teams=this.value;mRefresh()"><option value="">Ver las regatas de… (todos)</option>${opts}</select></div>
    </div>
    ${personPanel}
    <div class="m-card"><div class="m-card-body">${fixture}</div></div>`;
}

function mTeamsPointsTable(calc) {
  const t = calc.teams, w = calc.config.weights.teams;
  const hasAdj = mAdjList(calc.state, 'teams').length > 0;
  if (!t.played && !hasAdj) return '';
  const teamsArr = calc.state.teams.teams || [];
  const ids = [...teamsArr.flat(), ...t.sueltos];
  const rows = ids.map(pid => {
    const ti = teamsArr.findIndex(m => m.includes(pid));
    const raw = t.ptsByPilot[pid];
    const adj = mAdjSum(calc.state, 'teams', pid);
    const tot = mFmt((raw !== undefined ? raw * w : 0) + adj);
    return { pid, ti, raw, tot };
  }).sort((a, b) => a.tot - b.tot);
  return `<h3 class="m-h3">Puntos de la fase por participante</h3>
    <div class="results-wrap"><table class="results-table"><thead><tr><th>Participante</th><th>Equipo</th><th>Pts equipo (×${w})</th><th title="Ajustes de puntos de la fase de equipos">ADJ</th><th>Pts al general</th></tr></thead><tbody>
    ${rows.map(r => `<tr><td style="text-align:left">${mPerson(r.pid)}</td>
      <td>${r.ti >= 0 ? `<span class="m-team-pill" style="background:${MULTI_TEAM_COLORS[r.ti % MULTI_TEAM_COLORS.length]}">E${r.ti + 1}</span>` : '<span class="badge">Suelto</span>'}</td>
      <td class="pts-gross">${r.raw !== undefined ? mFmt(r.raw * w) : '—'}</td>${mAdjCell(calc.state, 'teams', r.pid)}<td class="pts-net">${r.tot}</td></tr>`).join('')}
    </tbody></table></div>
    ${mAdjSection(calc.state, 'teams', 'Se suman a los puntos de la fase de equipos de cada participante. No cambian el puesto de los equipos.')}`;
}

// ---------- MEDAL ----------
function renderMultiMedal(calc) {
  const el = document.getElementById('m-medal-container');
  const cfg = calc.config;
  const qual = calc.qualifiers;
  const rows = calc.rows.filter(r => r.inMedal).sort((a, b) => calc.medalDone ? a.finalPos - b.finalPos : a.preMedalPos - b.preMedalPos);
  const admin = currentUser ? `<div class="m-admin-bar">
      <button class="btn btn-sm btn-accent" onclick="showMultiRaceModal('medal',1)">${calc.medalDone ? 'Editar' : 'Cargar'} medal race</button>
      ${calc.state.medal.qualifiers ? '<button class="btn btn-sm" onclick="mResetMedal()">Recalcular clasificados</button>' : ''}
      ${mAdjButton('medal')}
    </div>` : '';
  el.innerHTML = admin + `
    <div class="info-box" style="margin-bottom:1rem">Entran los ${cfg.medalSize} mejores del ranking pre-medal. Una regata, puntaje ×${cfg.weights.medal}, no se descarta. Los que la corren quedan siempre arriba de los que no. Desempate: mejor puesto en la medal.
      ${calc.state.medal.qualifiers ? '' : '<br><strong>Clasificados provisorios</strong>: se congelan al cargar la medal race.'}</div>
    <div class="results-wrap"><table class="results-table">
      <thead><tr><th>${calc.medalDone ? 'Final' : 'Clasif.'}</th><th>Participante</th><th>Pre-medal</th><th>Medal</th><th>Pts ×${cfg.weights.medal}</th><th title="Ajustes de puntos de la medal">ADJ</th><th>Total</th></tr></thead>
      <tbody>${rows.map(r => `<tr><td><span class="pos-medal ${calc.medalDone && r.finalPos <= 3 ? 'pos-' + r.finalPos : ''}">${calc.medalDone ? r.finalPos + 'º' : r.preMedalPos + 'º'}</span></td>
        <td style="text-align:left">${mPerson(r.pid)}</td><td>${r.preMedal}</td>
        <td>${r.medalStatus ? `<span class="m-pen">${r.medalStatus}<sup>${r.medalRaw}</sup></span>` : (r.medalSlot ? r.medalSlot + 'º' : '—')}</td>
        <td class="pts-gross">${calc.medalDone ? mFmt(r.medalRaw * cfg.weights.medal) : '—'}</td>${mAdjCell(calc.state, 'medal', r.pid)}<td class="pts-net">${r.total}</td></tr>`).join('')}</tbody>
    </table></div>
    ${mAdjSection(calc.state, 'medal', 'Se suman a los puntos de la medal race. Solo aplican a quienes corren la medal.')}
    ${qual.length < allPilots.length ? `<div class="table-legend">No clasificaron: ${calc.rows.filter(r => !r.inMedal).sort((a, b) => a.preMedalPos - b.preMedalPos).map(r => esc(r.pilot.name)).join(', ')}</div>` : ''}`;
}

// ============================================================
//  ACCIONES DE ADMIN
// ============================================================

function mCalc() { return computeMulti(multiData.config, multiData.state, allPilots); }

async function mGenerateGroups() {
  const calc = mCalc();
  const cfg = multiData.config;
  const rr = multiData.state.rr;
  if (rr.matches.some(m => m.winner) && !confirm('Ya hay matches cargados. Si rearmás los grupos se borran todos los resultados del round robin. ¿Seguir?')) return;
  if (cfg.phases.fleet && !calc.fleet.complete && !confirm('La flota no está terminada. ¿Armar los grupos con el ranking actual igual?')) return;
  const seeds = cfg.phases.fleet && calc.fleet.started ? calc.fleet.rows.map(r => r.pid) : allPilots.map(p => p.id);
  const gs = cfg.groupSize;
  const byesCount = seeds.length % gs;
  const byes = seeds.slice(0, byesCount);
  const rest = seeds.slice(byesCount);
  const g = Math.floor(rest.length / gs);
  if (g < 1) { showToast('No alcanzan los participantes para armar grupos', 'error'); return; }
  const groups = mSnake(rest, g);
  const matches = [];
  groups.forEach((ids, gi) => {
    mRoundRobinPairs(ids).forEach((pairs, r) => pairs.forEach(([a, b]) => {
      if (a && b) matches.push({ id: mUid(), stage: 'A', key: 'G' + (gi + 1), round: r + 1, a, b, winner: null });
    }));
  });
  multiData.state.rr = { seeds, byes, groups, segments: null, matches };
  if (await saveMultiData()) { showToast('Grupos armados', 'success'); mRefresh(); }
}

async function mGenerateSegments() {
  const calc = mCalc();
  const rr = multiData.state.rr;
  if (!calc.rr.stageAComplete && !confirm('Todavía hay matches de grupos sin cargar o empates sin resolver. ¿Armar los segmentos con el orden actual igual?')) return;
  if (rr.matches.some(m => m.stage === 'B' && m.winner) && !confirm('Se borran los resultados de los segmentos. ¿Seguir?')) return;
  const gs = multiData.config.groupSize;
  const segments = Array.from({ length: gs }, (_, s) => calc.rr.groups.map(g => g.st.order[s]).filter(Boolean));
  segments[0] = [...calc.rr.byes, ...segments[0]];
  const matchesA = rr.matches.filter(m => m.stage === 'A');
  const matchesB = [];
  segments.forEach((ids, si) => {
    mRoundRobinPairs(ids).forEach((pairs, r) => pairs.forEach(([a, b]) => {
      if (a && b) matchesB.push({ id: mUid(), stage: 'B', key: 'S' + (si + 1), round: r + 1, a, b, winner: null });
    }));
  });
  rr.segments = segments;
  rr.matches = [...matchesA, ...matchesB];
  if (await saveMultiData()) { showToast('Segmentos armados', 'success'); mRefresh(); }
}

async function mSetMatchWinner(matchId, pid) {
  const m = multiData.state.rr.matches.find(x => x.id === matchId);
  if (!m) return;
  m.winner = m.winner === pid ? null : pid;
  if (await saveMultiData()) mRefresh();
}

async function mAddTiebreak(key, idsCsv) {
  const ids = idsCsv.split(',');
  const rr = multiData.state.rr;
  const prev = rr.matches.filter(m => m.key === key && m.tb).map(m => m.round);
  const round = prev.length ? Math.max(...prev) + 1 : 1;
  mRoundRobinPairs(ids).forEach(pairs => pairs.forEach(([a, b]) => {
    if (a && b) rr.matches.push({ id: mUid(), stage: key.startsWith('G') ? 'A' : 'B', key, round, a, b, winner: null, tb: true });
  }));
  if (await saveMultiData()) { showToast('Matches de desempate agregados', 'success'); mRefresh(); }
}

async function mGenerateTeams() {
  const calc = mCalc();
  const cfg = multiData.config;
  const tst = multiData.state.teams;
  if ((tst.races || []).some(r => r.order && r.order.length) && !confirm('Se borran los resultados de la fase de equipos. ¿Seguir?')) return;
  if (cfg.phases.rr && !calc.rr.complete && !confirm('El round robin no terminó. ¿Armar los equipos con el ranking actual igual?')) return;
  const order = calc.preEqOrder;
  const ts = cfg.teamSize;
  const T = Math.floor(order.length / ts);
  const s = order.length - T * ts;
  if (T < 2) { showToast('Hacen falta al menos 2 equipos', 'error'); return; }
  let sueltos = [];
  if (s > 0) {
    if (cfg.sueltoPick === 'manual') {
      sueltos = (cfg.sueltoManual || []).filter(id => order.includes(id)).slice(0, s);
      if (sueltos.length !== s) { showToast(`Elegí ${s} suelto(s) en "Configurar formato"`, 'error'); return; }
    } else sueltos = order.slice(-s);
  }
  const rest = order.filter(id => !sueltos.includes(id));
  const teams = mSnake(rest, T);
  const races = [];
  const base = mRoundRobinPairs(teams.map((_, i) => i));
  let round = 0;
  for (let leg = 0; leg < cfg.teamLegs; leg++) {
    base.forEach(pairs => {
      round++;
      pairs.forEach(([a, b]) => {
        if (a === null || b === null) return;
        const [t1, t2] = leg % 2 === 0 ? [a, b] : [b, a];
        races.push({ id: mUid(), round, t1, t2, order: [], preds: {}, sums: {}, refuerzo: {} });
      });
    });
  }
  multiData.state.teams = { teams, sueltos, races, fixedPts: tst.fixedPts || {} };
  if (await saveMultiData()) { showToast('Equipos armados', 'success'); mRefresh(); }
}

async function mSetFixedPts() {
  const st = multiData.state.teams;
  for (const sid of st.sueltos) {
    const cur = st.fixedPts[sid] !== undefined ? st.fixedPts[sid] : '';
    const v = prompt(`Puntos de la fase de equipos para ${mName(sid)}:`, cur);
    if (v === null) return;
    st.fixedPts[sid] = v === '' ? null : Number(v);
  }
  if (await saveMultiData()) { showToast('Puntos guardados', 'success'); mRefresh(); }
}

async function mResetMedal() {
  if (!confirm('Se borran los resultados de la medal race y se recalculan los clasificados con el ranking actual. ¿Seguir?')) return;
  multiData.state.medal = { qualifiers: null, results: null };
  if (await saveMultiData()) mRefresh();
}

// ---------- Modal de carga (flota / medal) ----------
function showMultiRaceModal(kind, num) {
  const calc = mCalc();
  let ids, existing, title;
  if (kind === 'fleet') {
    ids = allPilots.map(p => p.id);
    const race = multiData.state.fleet.races.find(r => r.num === num);
    existing = race ? race.results : null;
    title = `Flota · Regata ${num}`;
  } else {
    if (multiData.config.phases.teams && !calc.teams.complete && !multiData.state.medal.results &&
        !confirm('La fase de equipos no terminó, así que los clasificados a la medal pueden cambiar. ¿Cargar la medal igual?')) return;
    ids = calc.qualifiers;
    existing = multiData.state.medal.results;
    title = 'Medal Race';
  }
  if (!ids.length) { showToast('No hay participantes para cargar', 'error'); return; }
  multiRaceCtx = { kind, num, ids };
  document.getElementById('m-race-title').textContent = title;
  const n = ids.length;
  const opts = ids.map(id => `<option value="${id}">${esc(mName(id))}</option>`).join('');
  document.getElementById('m-race-body').innerHTML = ids.map((_, i) => `<div class="race-form-row" id="mrow-${i}">
      <div style="font-size:13px;font-weight:600;color:var(--text-mid)">${i + 1}º</div>
      <select id="mrp-${i}" onchange="mRaceFormUpdate()"><option value="">— elegir —</option>${opts}</select>
      <select id="mrs-${i}" style="font-size:12px"><option value="">Normal</option>${PENALTIES.map(p => `<option value="${p}">${p} (${n + 1}p)</option>`).join('')}</select>
    </div>`).join('');
  if (existing) {
    Object.keys(existing).forEach(pid => {
      const e = existing[pid];
      if (!e.slot) return;
      const i = e.slot - 1;
      const sp = document.getElementById('mrp-' + i), ss = document.getElementById('mrs-' + i);
      if (sp) sp.value = pid;
      if (ss && e.status) ss.value = e.status;
    });
  }
  mRaceFormUpdate();
  showModal('modal-multi-race');
}

function mRaceFormUpdate() {
  if (!multiRaceCtx) return;
  const n = multiRaceCtx.ids.length;
  const sel = Array.from({ length: n }, (_, i) => document.getElementById('mrp-' + i).value);
  for (let i = 0; i < n; i++) {
    const s = document.getElementById('mrp-' + i);
    const cur = s.value;
    const taken = new Set(sel.filter((v, j) => j !== i && v));
    s.innerHTML = '<option value="">— elegir —</option>' + multiRaceCtx.ids.filter(id => !taken.has(id)).map(id => `<option value="${id}">${esc(mName(id))}</option>`).join('');
    s.value = cur;
  }
}

async function saveMultiRace() {
  const ctx = multiRaceCtx;
  if (!ctx) return;
  const n = ctx.ids.length;
  const slots = [];
  for (let i = 0; i < n; i++) {
    const pid = document.getElementById('mrp-' + i).value;
    const status = document.getElementById('mrs-' + i).value || null;
    if (!pid) { showToast(`Falta el participante en el puesto ${i + 1}º`, 'error'); return; }
    slots.push({ slot: i + 1, pid, status });
  }
  const results = mScoreSlots(slots, n);
  if (ctx.kind === 'fleet') {
    const races = multiData.state.fleet.races;
    const ex = races.find(r => r.num === ctx.num);
    if (ex) ex.results = results; else races.push({ num: ctx.num, results });
  } else {
    multiData.state.medal.qualifiers = ctx.ids;
    multiData.state.medal.results = results;
  }
  if (await saveMultiData()) { closeModal('modal-multi-race'); showToast('Resultados guardados', 'success'); mRefresh(); }
}

async function clearMultiRace() {
  const ctx = multiRaceCtx;
  if (!ctx || !confirm('¿Borrar los resultados de esta regata?')) return;
  if (ctx.kind === 'fleet') multiData.state.fleet.races = multiData.state.fleet.races.filter(r => r.num !== ctx.num);
  else multiData.state.medal = { qualifiers: null, results: null };
  if (await saveMultiData()) { closeModal('modal-multi-race'); mRefresh(); }
}

// ---------- Modal regata por equipos ----------
function showMultiTeamRaceModal(raceId) {
  const st = multiData.state.teams;
  const cfg = multiData.config;
  const race = st.races.find(r => r.id === raceId);
  if (!race) return;
  multiTeamRaceCtx = { raceId };
  const colorOf = i => MULTI_TEAM_COLORS[i % MULTI_TEAM_COLORS.length];
  document.getElementById('m-trace-title').textContent = `Ronda ${race.round} · Equipo ${race.t1 + 1} vs Equipo ${race.t2 + 1}`;

  let sueltoHTML = '';
  st.sueltos.forEach(sid => {
    if (cfg.sueltoMode === 'prode' || cfg.sueltoMode === 'prode_marcador') {
      const pred = race.preds && race.preds[sid] !== undefined ? race.preds[sid] : '';
      sueltoHTML += `<div class="m-suelto-box"><div class="m-suelto-title">🔮 Pronóstico de ${esc(mName(sid))}</div><div class="row2">
        <div class="field" style="margin:0"><label>Ganador</label><select id="mt-pred-${sid}"><option value="">— sin pronóstico —</option>
          <option value="${race.t1}" ${String(pred) === String(race.t1) ? 'selected' : ''}>Equipo ${race.t1 + 1}</option>
          <option value="${race.t2}" ${String(pred) === String(race.t2) ? 'selected' : ''}>Equipo ${race.t2 + 1}</option></select></div>
        ${cfg.sueltoMode === 'prode_marcador' ? `<div class="field" style="margin:0"><label>Suma del ganador</label><input type="number" id="mt-sum-${sid}" min="1" value="${race.sums && race.sums[sid] ? race.sums[sid] : ''}"></div>` : '<div></div>'}
      </div></div>`;
    } else if (cfg.sueltoMode === 'refuerzo') {
      const ref = (race.refuerzo && race.refuerzo[sid]) || {};
      const mems = [...(st.teams[race.t1] || []), ...(st.teams[race.t2] || [])];
      sueltoHTML += `<div class="m-suelto-box"><div class="m-suelto-title">Refuerzo: ${esc(mName(sid))}</div><div class="row2">
        <div class="field" style="margin:0"><label>Corrió para</label><select id="mt-ref-${sid}" onchange="mTeamFormUpdate()"><option value="">No corrió esta regata</option>
          <option value="${race.t1}" ${String(ref.team) === String(race.t1) ? 'selected' : ''}>Equipo ${race.t1 + 1}</option>
          <option value="${race.t2}" ${String(ref.team) === String(race.t2) ? 'selected' : ''}>Equipo ${race.t2 + 1}</option></select></div>
        <div class="field" style="margin:0"><label>Reemplazó a</label><select id="mt-rep-${sid}" onchange="mTeamFormUpdate()"><option value="">—</option>${mems.map(id => `<option value="${id}" ${ref.replaced === id ? 'selected' : ''}>${esc(mName(id))}</option>`).join('')}</select></div>
      </div></div>`;
    }
  });

  document.getElementById('m-trace-teams').innerHTML = [race.t1, race.t2].map(ti => `<div class="m-trace-team" style="border-color:${colorOf(ti)}">
      <div style="font-weight:600;color:${colorOf(ti)};margin-bottom:4px">Equipo ${ti + 1}</div>
      ${(st.teams[ti] || []).map(pid => `<div style="font-size:13px;padding:2px 0">${mPerson(pid)}</div>`).join('')}</div>`).join('');
  document.getElementById('m-trace-suelto').innerHTML = sueltoHTML;
  const boats = cfg.teamSize * 2;
  document.getElementById('m-trace-body').innerHTML = Array.from({ length: boats }, (_, i) => `<div class="race-form-row" style="grid-template-columns:42px 1fr">
      <div style="font-size:13px;font-weight:600;color:var(--text-mid)">${i + 1}º</div>
      <select id="mtp-${i}" onchange="mTeamFormUpdate()"><option value="">— elegir —</option></select></div>`).join('');
  multiTeamRaceCtx.boats = boats;
  multiTeamRaceCtx.initial = race.order || [];
  mTeamFormUpdate(true);
  showModal('modal-multi-team-race');
}

function mTeamCandidates() {
  const st = multiData.state.teams;
  const race = st.races.find(r => r.id === multiTeamRaceCtx.raceId);
  const teamOf = {};
  (st.teams[race.t1] || []).forEach(id => { teamOf[id] = race.t1; });
  (st.teams[race.t2] || []).forEach(id => { teamOf[id] = race.t2; });
  if (multiData.config.sueltoMode === 'refuerzo') {
    st.sueltos.forEach(sid => {
      const t = document.getElementById('mt-ref-' + sid);
      const r = document.getElementById('mt-rep-' + sid);
      if (t && t.value !== '') {
        teamOf[sid] = Number(t.value);
        if (r && r.value) delete teamOf[r.value];
      }
    });
  }
  return teamOf;
}

function mTeamFormUpdate(initial) {
  const ctx = multiTeamRaceCtx;
  if (!ctx) return;
  const teamOf = mTeamCandidates();
  const cand = Object.keys(teamOf);
  const sel = Array.from({ length: ctx.boats }, (_, i) => initial ? (ctx.initial[i] || '') : document.getElementById('mtp-' + i).value);
  for (let i = 0; i < ctx.boats; i++) {
    const s = document.getElementById('mtp-' + i);
    const taken = new Set(sel.filter((v, j) => j !== i && v));
    s.innerHTML = '<option value="">— elegir —</option>' + cand.filter(id => !taken.has(id)).map(id => `<option value="${id}">[E${teamOf[id] + 1}] ${esc(mName(id))}</option>`).join('');
    s.value = cand.includes(sel[i]) ? sel[i] : '';
  }
  // Vista previa
  const order = Array.from({ length: ctx.boats }, (_, i) => document.getElementById('mtp-' + i).value);
  const prev = document.getElementById('m-trace-preview');
  if (order.every(Boolean)) {
    const st = multiData.state.teams;
    const race = st.races.find(r => r.id === ctx.raceId);
    let s = {}, first = null;
    order.forEach((pid, i) => { const t = teamOf[pid]; s[t] = (s[t] || 0) + i + 1; if (first === null) first = t; });
    const a = s[race.t1] || 0, b = s[race.t2] || 0;
    const win = a < b ? race.t1 : b < a ? race.t2 : (first === race.t1 ? race.t2 : race.t1);
    prev.innerHTML = `<div class="m-warn" style="background:#F0FDF4;border-color:#86EFAC;color:#166534">Equipo ${race.t1 + 1}: ${a} · Equipo ${race.t2 + 1}: ${b} → gana el <strong>Equipo ${win + 1}</strong></div>`;
  } else prev.innerHTML = '';
}

async function saveMultiTeamRace() {
  const ctx = multiTeamRaceCtx;
  const st = multiData.state.teams;
  const cfg = multiData.config;
  const race = st.races.find(r => r.id === ctx.raceId);
  const order = Array.from({ length: ctx.boats }, (_, i) => document.getElementById('mtp-' + i).value);
  const filled = order.filter(Boolean).length;
  if (filled > 0 && filled < ctx.boats) { showToast('Completá todos los puestos o dejalos todos vacíos (para guardar solo pronósticos)', 'error'); return; }
  race.order = filled ? order : [];
  race.preds = race.preds || {}; race.sums = race.sums || {}; race.refuerzo = race.refuerzo || {};
  st.sueltos.forEach(sid => {
    if (cfg.sueltoMode === 'prode' || cfg.sueltoMode === 'prode_marcador') {
      const p = document.getElementById('mt-pred-' + sid);
      if (p) race.preds[sid] = p.value === '' ? '' : Number(p.value);
      const sm = document.getElementById('mt-sum-' + sid);
      if (sm) race.sums[sid] = sm.value;
    } else if (cfg.sueltoMode === 'refuerzo') {
      const t = document.getElementById('mt-ref-' + sid), r = document.getElementById('mt-rep-' + sid);
      race.refuerzo[sid] = { team: t && t.value !== '' ? Number(t.value) : '', replaced: r ? r.value : '' };
      if (race.refuerzo[sid].team !== '' && !race.refuerzo[sid].replaced) { showToast('Indicá a quién reemplazó el refuerzo', 'error'); return; }
    }
  });
  if (await saveMultiData()) { closeModal('modal-multi-team-race'); showToast('Regata guardada', 'success'); mRefresh(); }
}

// ---------- Configuración del formato ----------
function showMultiConfigModal() {
  const c = multiData.config;
  document.getElementById('mc-fleet').checked = c.phases.fleet;
  document.getElementById('mc-rr').checked = c.phases.rr;
  document.getElementById('mc-teams').checked = c.phases.teams;
  document.getElementById('mc-medal').checked = c.phases.medal;
  document.getElementById('mc-fleet-races').value = c.fleetRaces;
  document.getElementById('mc-w-fleet').value = c.weights.fleet;
  document.getElementById('mc-w-rr').value = c.weights.rr;
  document.getElementById('mc-w-teams').value = c.weights.teams;
  document.getElementById('mc-w-medal').value = c.weights.medal;
  document.getElementById('mc-group-size').value = c.groupSize;
  document.getElementById('mc-team-size').value = c.teamSize;
  document.getElementById('mc-team-legs').value = c.teamLegs;
  document.getElementById('mc-medal-size').value = c.medalSize;
  document.getElementById('mc-suelto-mode').value = c.sueltoMode;
  document.getElementById('mc-suelto-pick').value = c.sueltoPick;
  document.getElementById('mc-suelto-list').innerHTML = allPilots.map(p => `<label style="display:inline-flex;align-items:center;gap:4px;font-size:13px;margin:2px 10px 2px 0"><input type="checkbox" value="${p.id}" ${(c.sueltoManual || []).includes(p.id) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('');
  mConfigPreview();
  showModal('modal-multi-config');
}

function mConfigPreview() {
  const n = allPilots.length;
  const gs = parseInt(document.getElementById('mc-group-size').value) || 4;
  const ts = parseInt(document.getElementById('mc-team-size').value) || 3;
  const pick = document.getElementById('mc-suelto-pick').value;
  document.getElementById('mc-suelto-list').style.display = pick === 'manual' ? '' : 'none';
  const byes = n % gs, groups = Math.floor((n - byes) / gs);
  const T = Math.floor(n / ts), s = n - T * ts;
  document.getElementById('mc-preview').innerHTML = `Con <strong>${n}</strong> participantes: round robin de <strong>${groups}</strong> grupo(s) de ${gs}${byes ? ` y <strong>${byes}</strong> pasa(n) directo a Ganadores` : ''} · equipos: <strong>${T}</strong> de ${ts}${s ? ` y <strong>${s}</strong> suelto(s)` : ', no queda nadie suelto'}.`;
}

async function saveMultiConfig() {
  const c = multiData.config;
  c.phases = {
    fleet: document.getElementById('mc-fleet').checked,
    rr: document.getElementById('mc-rr').checked,
    teams: document.getElementById('mc-teams').checked,
    medal: document.getElementById('mc-medal').checked
  };
  if (!Object.values(c.phases).some(Boolean)) { showToast('Elegí al menos una modalidad', 'error'); return; }
  const num = (id, def) => { const v = parseFloat(document.getElementById(id).value); return isNaN(v) ? def : v; };
  c.fleetRaces = Math.max(1, Math.round(num('mc-fleet-races', 2)));
  c.weights = { fleet: num('mc-w-fleet', 1), rr: num('mc-w-rr', 2), teams: num('mc-w-teams', 1), medal: num('mc-w-medal', 2) };
  c.groupSize = Math.max(3, Math.round(num('mc-group-size', 4)));
  c.teamSize = Math.max(2, Math.round(num('mc-team-size', 3)));
  c.teamLegs = Math.round(num('mc-team-legs', 2)) === 1 ? 1 : 2;
  c.medalSize = Math.max(2, Math.round(num('mc-medal-size', 8)));
  c.sueltoMode = document.getElementById('mc-suelto-mode').value;
  c.sueltoPick = document.getElementById('mc-suelto-pick').value;
  c.sueltoManual = [...document.querySelectorAll('#mc-suelto-list input:checked')].map(i => i.value);
  if (await saveMultiData()) { closeModal('modal-multi-config'); showToast('Formato guardado', 'success'); mRefresh(); }
}

// ---------- Modal de ajustes por modalidad ----------
let multiAdjPhase = null;

function showMultiAdjModal(phase) {
  multiAdjPhase = phase;
  const calc = mCalc();
  const ids = phase === 'medal' ? calc.qualifiers : allPilots.map(p => p.id);
  document.getElementById('m-adj-title').textContent = 'Ajustes de puntos · ' + M_ADJ_PHASES[phase];
  const notes = {
    fleet: 'Se suman al total de las regatas de flota (pueden cambiar el puesto en la flota). No tocan los puntos de las otras fases.',
    rr: 'Se suman a los puntos que el 1v1 aporta al general. No cambian victorias, segmentos ni el orden del 1v1.',
    teams: 'Se suman a los puntos de la fase de equipos del participante. No cambian el puesto de los equipos.',
    medal: 'Se suman a los puntos de la medal race. Solo para quienes corren la medal.'
  };
  document.getElementById('m-adj-note').textContent = notes[phase] + ' Positivo = penalización, negativo = beneficio.';
  document.getElementById('m-adj-pilot').innerHTML = ids.length
    ? [...ids].sort((a, b) => mName(a).localeCompare(mName(b))).map(id => `<option value="${id}">${esc(mName(id))}</option>`).join('')
    : '<option value="">(todavía no hay clasificados a la medal)</option>';
  document.getElementById('m-adj-points').value = '';
  document.getElementById('m-adj-reason').value = '';
  renderMultiAdjList();
  showModal('modal-multi-adj');
}

function renderMultiAdjList() {
  const list = mAdjList(multiData.state, multiAdjPhase);
  document.getElementById('m-adj-list').innerHTML = list.length
    ? list.map(a => `<div class="m-adj-row">${mPerson(a.pid)}<span class="m-adj-reason">${esc(a.reason)}</span>
        <strong style="color:${a.points > 0 ? '#991B1B' : '#166534'}">${a.points > 0 ? '+' : ''}${mFmt(a.points)}</strong>
        <button class="btn btn-sm btn-danger" onclick="deleteMultiAdj('${a.id}')">×</button></div>`).join('')
    : '<div style="font-size:13px;color:var(--text-light)">Sin ajustes en esta fase.</div>';
}

async function addMultiAdj() {
  const pid = document.getElementById('m-adj-pilot').value;
  const points = parseFloat(document.getElementById('m-adj-points').value);
  const reason = document.getElementById('m-adj-reason').value.trim();
  if (!pid || isNaN(points) || points === 0 || !reason) { showToast('Completá participante, puntos (distintos de 0) y motivo', 'error'); return; }
  const adj = multiData.state.adjustments;
  adj[multiAdjPhase] = adj[multiAdjPhase] || [];
  adj[multiAdjPhase].push({ id: mUid(), pid, points, reason, created_at: new Date().toISOString() });
  if (await saveMultiData()) {
    document.getElementById('m-adj-points').value = '';
    document.getElementById('m-adj-reason').value = '';
    renderMultiAdjList(); mRefresh(); showToast('Ajuste guardado', 'success');
  }
}

async function deleteMultiAdj(id) {
  if (!confirm('¿Eliminar este ajuste?')) return;
  const adj = multiData.state.adjustments;
  adj[multiAdjPhase] = (adj[multiAdjPhase] || []).filter(a => a.id !== id);
  if (await saveMultiData()) { renderMultiAdjList(); mRefresh(); showToast('Ajuste eliminado', 'success'); }
}
