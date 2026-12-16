// Mafiya — oyun serveri (asılılıqsız, yalnız Node.js)
// Telefonlar hər ~1.5 saniyədən bir /api/state soruşur (polling) — Cloudflare tunnel-də də işləyir.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');

const ROLES = {
  don:      { name: 'Don',        team: 'mafia', desc: 'Mafiyanın başçısı. Mafiya gecəsində kimin vurulacağına sən qərar verirsən.' },
  mafia:    { name: 'Mafiya',     team: 'mafia', desc: 'Gecə yoldaşlarınla birlikdə qurban seçirsən.' },
  komissar: { name: 'Komissar',   team: 'city',  desc: 'Komissar gecəsində bir nəfəri vurursan. Mafiyanı tapsan, oyundan çıxır.' },
  doctor:   { name: 'Həkim',      team: 'city',  desc: 'Mafiya gecəsindən əvvəl bir nəfəri qoruyursan.' },
  kamikadze:{ name: 'Kamikadze',  team: 'city',  desc: 'İstədiyin vaxt partlaya bilərsən: seçdiyin oyunçu səninlə birlikdə oyundan çıxır. Oyundan çıxarılsan da, özünlə birini aparırsan.' },
  citizen:  { name: 'Dinc sakin', team: 'city',  desc: 'Gündüz müzakirədə mafiyanı tap və səs ver.' },
};
const STEP_NAMES = { komissar: 'Komissar gecəsi', doctor: 'Həkim gecəsi', mafia: 'Mafiya gecəsi' };

const games = new Map();

const rid = (n = 6) => crypto.randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const newGameId = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do { id = Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join(''); } while (games.has(id));
  return id;
};

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

// ---------- Oyun məntiqi ----------
const nameOf = (g, pid) => (g.players.find(p => p.id === pid) || {}).name || '?';
const teamOf = (g, pid) => g.roles[pid] ? ROLES[g.roles[pid]].team : null;
const isAlive = (g, pid) => g.alive[pid] === true;
const aliveMafia = g => g.players.filter(p => isAlive(g, p.id) && teamOf(g, p.id) === 'mafia').map(p => p.id);

function announce(g, text, kind = 'info') {
  g.annSeq += 1;
  g.announcements.push({ id: g.annSeq, text, kind, at: Date.now() });
  if (g.announcements.length > 50) g.announcements.shift();
}

// Mafiya liderini (qərar verən şəxsi) yoxla
function ensureLeader(g) {
  if (g.leader && isAlive(g, g.leader)) return;
  const mafs = aliveMafia(g);
  if (!mafs.length) { g.leader = null; g.successor = null; g.needAssign = null; return; }
  if (g.successor && isAlive(g, g.successor) && teamOf(g, g.successor) === 'mafia') {
    g.leader = g.successor; g.successor = null; g.needAssign = null;
    return;
  }
  // Varis təyin olunmayıb: çıxan lider yerinə adam təyin etməlidir
  if (g.leader) g.needAssign = g.leader;
  g.leader = null; g.successor = null;
}

function checkWin(g) {
  if (g.phase !== 'dealt') return;
  const mafia = aliveMafia(g).length;
  const city = g.players.filter(p => isAlive(g, p.id)).length - mafia;
  let winner = null;
  if (mafia === 0) winner = 'city';
  else if (mafia >= city) winner = 'mafia';
  if (winner) {
    g.winner = winner; g.phase = 'over'; g.step = null;
    announce(g, winner === 'city' ? 'Oyun bitdi. Dinc sakinlər qalib gəldi! 🎉' : 'Oyun bitdi. Mafiya qalib gəldi! 🗡️', 'win');
  }
}

// Bir və ya bir neçə oyunçunu eyni anda oyundan çıxar
function eliminate(g, ...pids) {
  for (const pid of pids) {
    g.alive[pid] = false;
    if (g.successor === pid) g.successor = null;
    // Kamikadze oyundan çıxarılırsa, özü ilə birini aparmaq hüququ qazanır
    if (g.roles[pid] === 'kamikadze' && !g.kamikazeUsed[pid]) g.kamikazePending[pid] = true;
  }
  // Gecə seçimi edəcək şəxs çıxıbsa, mərhələni bağla
  if (g.step && g.step !== 'mafia' && !actorsFor(g, g.step).length) {
    g.hostNote = `${STEP_NAMES[g.step]}: seçim edəcək oyunçu oyundan çıxdı.`; g.step = null;
  }
  ensureLeader(g);
  if (g.step === 'mafia' && !actorsFor(g, 'mafia').length) {
    g.hostNote = 'Mafiya gecəsi: qərar verən oyunçu oyundan çıxdı. Mərhələni yenidən başladın.'; g.step = null;
  }
  checkWin(g);
}

function kamikaze(g, pid, target) {
  const self = nameOf(g, pid), other = nameOf(g, target);
  g.kamikazeUsed[pid] = true;
  if (g.kamikazePending[pid]) {
    delete g.kamikazePending[pid];
    announce(g, `💣 Kamikadze ${self} oyundan çıxarkən özü ilə apardı: ${other}`, 'kill');
    eliminate(g, target);
  } else {
    announce(g, `💣 Kamikadze ${self} partladı və özü ilə apardı: ${other}`, 'kill');
    eliminate(g, pid, target);
  }
}

// Gecə mərhələsində kim seçim edir
function actorsFor(g, step) {
  if (step === 'mafia') return g.leader && isAlive(g, g.leader) ? [g.leader] : [];
  return g.players.filter(p => isAlive(g, p.id) && g.roles[p.id] === step).map(p => p.id);
}

function startStep(g, step) {
  if (step === 'komissar' && g.lastStep === 'mafia') g.protected = null; // yeni gecə
  if (step === 'mafia') {
    ensureLeader(g);
    if (!g.leader) { // heç kim təyin olunmayıb — qalan mafiyalardan birini seç
      const mafs = aliveMafia(g);
      if (mafs.length) { g.leader = mafs[crypto.randomInt(mafs.length)]; g.needAssign = null; }
    }
  }
  g.lastStep = step;
  if (!actorsFor(g, step).length) {
    g.step = null;
    g.hostNote = `${STEP_NAMES[step]}: seçim edəcək oyunçu oyunda yoxdur. Növbəti mərhələyə keçin.`;
    return;
  }
  g.step = step;
  g.hostNote = `${STEP_NAMES[step]} başladı. Seçim gözlənilir…`;
}

function applyChoice(g, pid, step, target) {
  g.step = null;
  if (step === 'doctor') {
    g.protected = target;
    if (target === pid) g.doctorSelfUsed[pid] = true; // özünü yalnız 1 dəfə qoruya bilər
    g.hostNote = 'Həkim seçimini etdi. İndi Mafiya gecəsini başlada bilərsiniz.';
    g.lastChoice = `Həkim qorudu: ${nameOf(g, target)}`;
    return;
  }
  if (step === 'komissar') {
    g.lastChoice = `Komissar vurdu: ${nameOf(g, target)}`;
    if (teamOf(g, target) === 'mafia') {
      announce(g, `Komissar Mafiyanı düzgün tapdı. Vurulan şəxs: ${nameOf(g, target)}`, 'kill');
      eliminate(g, target);
    } else {
      announce(g, 'Komissar düzgün seçim etmədi.', 'miss');
    }
    g.hostNote = 'Komissar seçimini etdi.';
    return;
  }
  if (step === 'mafia') {
    g.lastChoice = `Mafiya vurdu: ${nameOf(g, target)}`;
    if (g.protected && g.protected === target) {
      announce(g, 'Mafiyalar həkimin qoruduğu şəxsi vurdu. Bu gecə heç kim ölmədi.', 'save');
    } else {
      announce(g, `Gecə vurulan şəxs: ${nameOf(g, target)}`, 'kill');
      eliminate(g, target);
    }
    g.protected = null;
    g.hostNote = 'Mafiya seçimini etdi.';
  }
}

function deal(g, counts) {
  const n = g.players.length;
  const cnt = k => Math.max(0, Math.floor(Number(counts[k]) || 0));
  const special = { don: Math.min(cnt('don'), 1), mafia: cnt('mafia'), komissar: cnt('komissar'), doctor: cnt('doctor'), kamikadze: cnt('kamikadze') };
  const total = Object.values(special).reduce((a, b) => a + b, 0);
  if (n < 3) return 'Ən azı 3 oyunçu lazımdır.';
  if (special.don + special.mafia < 1) return 'Ən azı 1 mafiya olmalıdır.';
  if (total > n) return `Rol sayı (${total}) oyunçu sayından (${n}) çoxdur.`;
  const deck = [];
  for (const [k, v] of Object.entries(special)) for (let i = 0; i < v; i++) deck.push(k);
  while (deck.length < n) deck.push('citizen');
  for (let i = deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  g.roles = {}; g.alive = {};
  g.players.forEach((pl, i) => { g.roles[pl.id] = deck[i]; g.alive[pl.id] = true; });
  const mafs = aliveMafia(g);
  g.leader = mafs.find(id => g.roles[id] === 'don') || mafs[0];
  Object.assign(g, { doctorSelfUsed: {}, kamikazeUsed: {}, kamikazePending: {}, successor: null, needAssign: null, step: null, lastStep: null, protected: null,
    winner: null, announcements: [], hostNote: '', lastChoice: '', phase: 'dealt' });
  g.round += 1;
  return null;
}

// ---------- Görünüşlər ----------
// Oyundan çıxan Kamikadze hələ seçim edirsə, onun adı (hamıya açıq)
function kamikazeChoosing(g) {
  if (g.phase !== 'dealt') return null;
  const ids = Object.keys(g.kamikazePending || {});
  return ids.length ? ids.map(id => nameOf(g, id)).join(', ') : null;
}

function publicPlayers(g, reveal) {
  return g.players.map(p => ({
    id: p.id, name: p.name,
    alive: g.phase === 'lobby' ? true : isAlive(g, p.id),
    online: Date.now() - (g.seen[p.id] || 0) < 6000,
    role: reveal && g.roles[p.id] ? g.roles[p.id] : null,
  }));
}

function hostView(g) {
  // Aparıcı özü də oynayırsa, oyun bitənə qədər rolları görmür
  const canSeeRoles = !g.hostPlays || g.phase === 'over';
  return {
    gameId: g.id, phase: g.phase, round: g.round, hostPlays: g.hostPlays, step: g.step,
    kamikazeChoosing: kamikazeChoosing(g),
    hostNote: g.hostNote,
    lastChoice: canSeeRoles ? g.lastChoice : '',
    leader: canSeeRoles && g.leader ? nameOf(g, g.leader) : null,
    protected: canSeeRoles && g.protected ? nameOf(g, g.protected) : null,
    players: publicPlayers(g, canSeeRoles),
  };
}

function playerView(g, pid) {
  const me = g.players.find(p => p.id === pid);
  if (!me) return { removed: true };
  const view = {
    gameId: g.id, phase: g.phase, round: g.round, step: g.step, winner: g.winner,
    kamikazeChoosing: kamikazeChoosing(g),
    me: { id: me.id, name: me.name, alive: g.phase === 'lobby' ? true : isAlive(g, pid) },
    players: publicPlayers(g, g.phase === 'over'),
    announcements: g.announcements.slice(-10),
  };
  const roleKey = g.roles[pid];
  if (g.phase === 'lobby' || !roleKey) return view;
  view.role = { key: roleKey, ...ROLES[roleKey] };
  const alivePlayers = g.players.filter(p => isAlive(g, p.id));

  if (ROLES[roleKey].team === 'mafia') {
    view.teammates = g.players
      .filter(p => p.id !== pid && teamOf(g, p.id) === 'mafia')
      .map(p => ({ id: p.id, name: p.name, role: ROLES[g.roles[p.id]].name, alive: isAlive(g, p.id), leader: p.id === g.leader }));
    view.isLeader = g.leader === pid;
    view.leaderName = g.leader ? nameOf(g, g.leader) : null;
    if (view.isLeader) {
      view.successor = g.successor ? nameOf(g, g.successor) : null;
      view.successorOptions = view.teammates.filter(t => t.alive).map(t => ({ id: t.id, name: t.name }));
    }
    if (g.needAssign === pid) {
      view.assignOptions = aliveMafia(g).map(id => ({ id, name: nameOf(g, id) }));
    }
  }

  // Kamikadze: istədiyi vaxt partlaya bilər, çıxarılanda da birini aparır
  if (roleKey === 'kamikadze' && g.phase === 'dealt') {
    const pending = !!g.kamikazePending[pid];
    const canExplode = isAlive(g, pid) && !g.kamikazeUsed[pid];
    if (pending || canExplode) {
      view.kamikaze = { pending, targets: alivePlayers.filter(p => p.id !== pid).map(p => ({ id: p.id, name: p.name })) };
    }
  }

  // Gecə seçimi: yalnız seçim edən şəxsin ekranında açılır
  if (g.step && g.phase === 'dealt' && actorsFor(g, g.step).includes(pid)) {
    let targets = alivePlayers.filter(p => p.id !== pid);
    const selfUsed = g.step === 'doctor' && g.doctorSelfUsed[pid];
    if (g.step === 'doctor') targets = selfUsed ? alivePlayers.filter(p => p.id !== pid) : alivePlayers; // özünü 1 dəfə
    if (g.step === 'mafia') targets = alivePlayers.filter(p => teamOf(g, p.id) !== 'mafia');
    view.action = {
      step: g.step,
      title: { komissar: 'Kimi vurmaq istəyirsən?', doctor: 'Kimi qorumaq istəyirsən?', mafia: 'Bu gecə kimi vururuq?' }[g.step],
      verb: { komissar: 'Vur', doctor: 'Qoru', mafia: 'Vur' }[g.step],
      note: g.step === 'doctor' ? (selfUsed ? 'Özünü artıq bir dəfə qorumusan, bir daha olmaz.' : 'Özünü oyun ərzində yalnız 1 dəfə qoruya bilərsən.') : '',
      targets: targets.map(p => ({ id: p.id, name: p.name })),
    };
  }
  return view;
}

// ---------- HTTP ----------
function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function serveFile(res, file) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  fs.readFile(path.join(PUBLIC, file), (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Tapılmadı'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

function cleanName(s) { return String(s || '').trim().replace(/\s+/g, ' ').slice(0, 24); }

function addPlayer(g, name) {
  const player = { id: rid(12), name };
  g.players.push(player);
  g.seen[player.id] = Date.now();
  return player;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'GET') {
    if (p === '/') return serveFile(res, 'index.html');
    if (/^\/(g|host)\/[A-Za-z0-9]{4}$/.test(p)) return serveFile(res, 'game.html');
    if (/^\/[a-z]+\.(css|js|svg)$/.test(p)) return serveFile(res, p.slice(1));
  }

  if (p === '/api/info' && req.method === 'GET') return json(res, 200, { port: PORT, lan: lanAddresses() });

  if (p === '/api/create' && req.method === 'POST') {
    const body = await readBody(req);
    const hostPlays = !!body.hostPlays;
    const name = cleanName(body.name);
    if (hostPlays && !name) return json(res, 400, { error: 'Adınızı yazın.' });
    const g = { id: newGameId(), hostToken: rid(16), hostPlays, phase: 'lobby', round: 0, players: [], roles: {}, alive: {},
      seen: {}, doctorSelfUsed: {}, kamikazeUsed: {}, kamikazePending: {}, announcements: [], annSeq: 0, step: null, hostNote: '', lastChoice: '', createdAt: Date.now() };
    games.set(g.id, g);
    const out = { gameId: g.id, hostToken: g.hostToken };
    if (hostPlays) out.playerId = addPlayer(g, name).id;
    return json(res, 200, out);
  }

  if (p === '/api/state' && req.method === 'GET') {
    const g = games.get((url.searchParams.get('game') || '').toUpperCase());
    if (!g) return json(res, 404, { error: 'Oyun tapılmadı' });
    const out = {};
    const ht = url.searchParams.get('host');
    if (ht) {
      if (ht !== g.hostToken) return json(res, 403, { error: 'İcazə yoxdur' });
      out.host = hostView(g);
    }
    const pid = url.searchParams.get('player');
    if (pid) { g.seen[pid] = Date.now(); out.player = playerView(g, pid); }
    return json(res, 200, out);
  }

  if (p === '/api/join' && req.method === 'POST') {
    const body = await readBody(req);
    const g = games.get(String(body.gameId || '').toUpperCase());
    if (!g) return json(res, 404, { error: 'Oyun tapılmadı. Linki yoxlayın.' });
    const name = cleanName(body.name);
    if (!name) return json(res, 400, { error: 'Adınızı yazın.' });
    if (g.phase !== 'lobby') return json(res, 409, { error: 'Kartlar artıq paylanıb. Aparıcıdan lobbiyə qayıtmasını istəyin.' });
    if (g.players.some(x => x.name.toLowerCase() === name.toLowerCase())) return json(res, 409, { error: 'Bu ad artıq var. Başqa ad yazın.' });
    return json(res, 200, { playerId: addPlayer(g, name).id });
  }

  // Oyunçunun gecə seçimi və mafiya varisi
  if (p === '/api/action' && req.method === 'POST') {
    const body = await readBody(req);
    const g = games.get(String(body.gameId || '').toUpperCase());
    if (!g || g.phase !== 'dealt') return json(res, 409, { error: 'Oyun gedişində deyil.' });
    const pid = body.playerId, target = body.target, type = body.type;
    if (!g.roles[pid]) return json(res, 403, { error: 'Oyunçu tapılmadı.' });

    if (type === 'night') {
      const view = playerView(g, pid);
      if (!view.action || view.action.step !== body.step) return json(res, 409, { error: 'Hazırda seçim növbəsi sizdə deyil.' });
      if (!view.action.targets.some(t => t.id === target)) return json(res, 400, { error: 'Bu oyunçunu seçmək olmaz.' });
      applyChoice(g, pid, g.step, target);
      return json(res, 200, { ok: true });
    }
    if (type === 'kamikaze') {
      const k = playerView(g, pid).kamikaze;
      if (!k) return json(res, 403, { error: 'Partlamaq hüququnuz yoxdur.' });
      if (!k.targets.some(t => t.id === target)) return json(res, 400, { error: 'Bu oyunçunu seçmək olmaz.' });
      kamikaze(g, pid, target);
      return json(res, 200, { ok: true });
    }
    if (type === 'successor') { // lider öz varisini təyin edir
      if (g.leader !== pid) return json(res, 403, { error: 'Yalnız qərar verən mafiya varis təyin edə bilər.' });
      if (target && !(isAlive(g, target) && teamOf(g, target) === 'mafia' && target !== pid)) return json(res, 400, { error: 'Yanlış seçim.' });
      g.successor = target || null;
      return json(res, 200, { ok: true });
    }
    if (type === 'assign') { // çıxan lider yerinə adam təyin edir
      if (g.needAssign !== pid) return json(res, 403, { error: 'İcazə yoxdur.' });
      if (!(isAlive(g, target) && teamOf(g, target) === 'mafia')) return json(res, 400, { error: 'Yanlış seçim.' });
      g.leader = target; g.needAssign = null;
      return json(res, 200, { ok: true });
    }
    return json(res, 400, { error: 'Naməlum əməliyyat.' });
  }

  if (p.startsWith('/api/host/') && req.method === 'POST') {
    const body = await readBody(req);
    const g = games.get(String(body.gameId || '').toUpperCase());
    if (!g || body.hostToken !== g.hostToken) return json(res, 403, { error: 'İcazə yoxdur' });
    const action = p.slice('/api/host/'.length);
    const ok = () => json(res, 200, { ok: true });

    if (action === 'deal') {
      const err = deal(g, body.counts || {});
      return err ? json(res, 400, { error: err }) : ok();
    }
    if (action === 'reset') {
      Object.assign(g, { phase: 'lobby', roles: {}, alive: {}, step: null, announcements: [], hostNote: '', lastChoice: '', winner: null });
      return ok();
    }
    if (action === 'kick') {
      if (g.phase !== 'lobby') return json(res, 409, { error: 'Oyun gedərkən oyunçunu silmək olmaz. "Oyundan çıxar" istifadə edin.' });
      g.players = g.players.filter(x => x.id !== body.playerId);
      delete g.seen[body.playerId];
      return ok();
    }
    if (g.phase !== 'dealt') return json(res, 409, { error: 'Oyun gedişində deyil.' });

    if (action === 'night') {
      if (!STEP_NAMES[body.step]) return json(res, 400, { error: 'Naməlum mərhələ.' });
      startStep(g, body.step);
      return ok();
    }
    if (action === 'cancel-night') {
      g.step = null; g.hostNote = 'Gecə mərhələsi dayandırıldı.';
      return ok();
    }
    if (action === 'eliminate') {
      if (!isAlive(g, body.playerId)) return json(res, 400, { error: 'Bu oyunçu artıq çıxıb.' });
      announce(g, `Oyundan çıxarıldı: ${nameOf(g, body.playerId)}`, 'out');
      if (g.step && actorsFor(g, g.step).every(id => id === body.playerId)) g.step = null;
      eliminate(g, body.playerId);
      return ok();
    }
    if (action === 'revive') {
      if (g.roles[body.playerId] === undefined || isAlive(g, body.playerId)) return json(res, 400, { error: 'Yanlış seçim.' });
      g.alive[body.playerId] = true;
      delete g.kamikazePending[body.playerId];
      if (g.needAssign === body.playerId) { g.needAssign = null; g.leader = body.playerId; }
      announce(g, `Oyuna qaytarıldı: ${nameOf(g, body.playerId)}`, 'info');
      return ok();
    }
  }

  res.writeHead(404); res.end('Tapılmadı');
});

// Köhnə oyunları təmizlə (12 saatdan çox)
setInterval(() => {
  for (const [id, g] of games) if (Date.now() - g.createdAt > 12 * 3600e3) games.delete(id);
}, 3600e3).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nMafiya serveri işləyir.`);
  console.log(`Bu kompüterdə:  http://localhost:${PORT}`);
  for (const ip of lanAddresses()) console.log(`Eyni Wi-Fi şəbəkəsində:  http://${ip}:${PORT}`);
  console.log('');
});
