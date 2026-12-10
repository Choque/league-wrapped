#!/usr/bin/env node
// IFFA Saisonrückblick. Reads one Sleeper league and writes data.json, which index.html renders.
// Run:  node build.mjs            (uses LEAGUE_ID below)
//       node build.mjs 1234567    (any other Sleeper league)
// No dependencies. Needs Node 18+ for fetch.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const LEAGUE_ID = '1313187459563003904';
const API = 'https://api.sleeper.app/v1';
// Toilet Bowl: the loser of each game moves on and the loser of the last game finishes last. Set false for a normal consolation bracket.
const TOILET_LOSER_ADVANCES = true;

// which positions may fill which lineup slot
const ELIG = { QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'], DL: ['DL'], LB: ['LB'], DB: ['DB'],
  FLEX: ['RB', 'WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'], IDP_FLEX: ['DL', 'LB', 'DB'] };

const sum = a => a.reduce((s, x) => s + x, 0);
const r2 = x => Math.round(x * 100) / 100;
const top = (arr, val) => arr.reduce((b, x) => (b === null || val(x) > val(b) ? x : b), null);
// rank 1 = highest value (or lowest with desc = false). Returns { key: rank }.
const rankBy = (keys, val, desc = true) => Object.fromEntries([...keys].sort((a, b) => (desc ? val(b) - val(a) : val(a) - val(b))).map((k, i) => [k, i + 1]));

export function compute({ league, users, rosters, state, matchups, transactions, picks, wb, lb, players }) {
  const n = rosters.length, pws = league.settings?.playoff_week_start || 15;
  const live = String(state.season) === String(league.season) && state.season_type === 'regular';
  const lastDone = live ? state.week - 1 : 18;
  const REG = [];
  for (let w = 1; w < pws && w <= lastDone; w++) if ((matchups[w] || []).some(m => (m.points || 0) > 0)) REG.push(w);
  if (!REG.length) throw new Error('No completed week in this league yet.');
  const lastReg = REG[REG.length - 1];

  const userOf = Object.fromEntries(users.map(u => [u.user_id, u]));
  // same as the IFFA graphics: "AschaffenburgHoneyBadgers" -> "Aschaffenburg Honey Badgers", so capitals keep their word breaks
  const nice = n => /\s/.test(n) ? n : n.replace(/([a-zäöüß])([A-ZÄÖÜ])/g, '$1 $2');
  const T = Object.fromEntries(rosters.map(r => { const u = userOf[r.owner_id] || {};
    return [r.roster_id, { rid: r.roster_id, user: u.display_name || `Team ${r.roster_id}`, team: nice(u.metadata?.team_name || u.display_name || `Team ${r.roster_id}`) }]; }));
  const rids = rosters.map(r => r.roster_id);

  const meta = Object.fromEntries((picks || []).map(p => [p.player_id, p.metadata || {}]));
  const P = id => players[id] || {};
  const nm = id => `${P(id).first_name || meta[id]?.first_name || ''} ${P(id).last_name || meta[id]?.last_name || ''}`.trim() || String(id);
  const pos = id => P(id).fantasy_positions?.[0] || P(id).position || meta[id]?.position || '?';
  const elig = id => P(id).fantasy_positions || [pos(id)];
  const pl = id => ({ name: nm(id), pos: pos(id), nfl: P(id).team || meta[id]?.team || '' });

  // Best possible lineup from everyone on the roster that week.
  // ponytail: greedy, narrow slots first. Exact unless a player is eligible at two single slots (DL/LB), then off by a point or two. Use a real assignment solver if that ever matters.
  const SLOTS = (league.roster_positions || []).filter(s => ELIG[s]).sort((a, b) => ELIG[a].length - ELIG[b].length);
  const optimal = pp => { const pool = Object.entries(pp).map(([id, pts]) => ({ id, pts: pts || 0, e: elig(id) })).sort((a, b) => b.pts - a.pts), used = new Set(); let s = 0;
    for (const slot of SLOTS) { const p = pool.find(p => !used.has(p.id) && p.e.some(x => ELIG[slot].includes(x))); if (p) { used.add(p.id); s += p.pts; } }
    return s; };

  // ---- one row per team and week ----
  const W = {};
  for (const w of REG) { W[w] = {};
    for (const m of matchups[w]) { const pp = m.players_points || {}, sp = {};
      (m.starters || []).forEach((id, i) => { if (id && id !== '0') sp[id] = m.starters_points?.[i] ?? pp[id] ?? 0; });
      W[w][m.roster_id] = { w, rid: m.roster_id, pts: m.points || 0, mid: m.matchup_id, sp, pp, opt: Math.max(optimal(pp), m.points || 0) }; }
    const rows = Object.values(W[w]), order = [...rows].sort((a, b) => b.pts - a.pts);
    for (const a of rows) { const o = a.mid == null ? null : rows.find(b => b !== a && b.mid === a.mid);
      a.opp = o ? o.rid : null; a.oppPts = o ? o.pts : null; a.oppOpt = o ? o.opt : null;
      a.rank = order.indexOf(a) + 1; a.beat = rows.filter(b => b !== a && b.pts < a.pts).length + rows.filter(b => b !== a && b.pts === a.pts).length / 2; } }
  const weeksOf = rid => REG.map(w => W[w][rid]).filter(Boolean);
  const seasonPts = {};   // points a player scored while on any roster of this league
  for (const w of REG) for (const row of Object.values(W[w])) for (const [id, p] of Object.entries(row.pp)) seasonPts[id] = (seasonPts[id] || 0) + (p || 0);

  // ---- draft: rank inside the position, at the draft and at the end ----
  const dp = (picks || []).filter(p => p.player_id).sort((a, b) => a.pick_no - b.pick_no).map(p => ({ id: p.player_id, rid: p.roster_id ?? rosters.find(r => r.owner_id === p.picked_by)?.roster_id, round: p.round, pick: p.pick_no, pos: pos(p.player_id), pts: seasonPts[p.player_id] || 0 }));
  const byPos = {}; for (const p of dp) (byPos[p.pos] ||= []).push(p);
  for (const list of Object.values(byPos)) { list.forEach((p, i) => { p.posDraft = i + 1; }); [...list].sort((a, b) => b.pts - a.pts).forEach((p, i) => { p.posFinish = i + 1; }); }
  const rounds = Math.max(0, ...dp.map(p => p.round));
  const pickOut = p => p && ({ ...pl(p.id), round: p.round, pick: p.pick, pts: r2(p.pts), posDraft: p.posDraft, posFinish: p.posFinish });

  // ---- transactions ----
  const X = Object.fromEntries(rids.map(r => [r, { moves: 0, trades: 0, failed: 0, adds: {}, drops: {}, addWeek: {}, dropLog: [], first: null }]));
  for (let w = 1; w <= lastReg; w++) for (const t of transactions[w] || []) {
    const ids = (t.roster_ids || []).filter(r => X[r]); if (!ids.length) continue;
    if (t.type === 'trade') { if (t.status === 'complete') ids.forEach(r => { X[r].trades++; }); continue; }
    if (t.status !== 'complete') { if (t.status === 'failed') X[ids[0]].failed++; continue; }
    X[ids[0]].moves++;
    for (const [id, r] of Object.entries(t.adds || {})) if (X[r]) { const x = X[r]; x.adds[id] = (x.adds[id] || 0) + 1; x.addWeek[id] = Math.min(x.addWeek[id] ?? 99, w);
      if (!x.first || t.created < x.first.t) x.first = { t: t.created, id, w }; }
    for (const [id, r] of Object.entries(t.drops || {})) if (X[r]) { X[r].drops[id] = (X[r].drops[id] || 0) + 1; X[r].dropLog.push({ id, w }); }
  }

  // ---- facts per team ----
  const S = {};
  for (const rid of rids) { const rows = weeksOf(rid), games = rows.filter(a => a.opp != null), x = X[rid];
    const won = a => a.pts > a.oppPts, lost = a => a.pts < a.oppPts;
    const w = games.filter(won).length, l = games.filter(lost).length;
    let streak = 0, cur = 0; for (const a of games) { cur = won(a) ? cur + 1 : 0; streak = Math.max(streak, cur); }
    const g = a => a && ({ w: a.w, opp: T[a.opp].team, pts: r2(a.pts), oppPts: r2(a.oppPts) });
    // players
    const started = {}, benched = {}; let single = null;
    for (const a of rows) { for (const [id, p] of Object.entries(a.sp)) { started[id] = (started[id] || 0) + p; if (!single || p > single.pts) single = { id, pts: p, w: a.w }; }
      for (const [id, p] of Object.entries(a.pp)) if (!(id in a.sp)) benched[id] = (benched[id] || 0) + (p || 0); }
    const pf = sum(rows.map(a => a.pts)), mvpId = top(Object.keys(started), id => started[id]), kingId = top(Object.keys(benched), id => benched[id]);
    const mvpBest = mvpId && top(rows.filter(a => mvpId in a.sp), a => a.sp[mvpId]);
    const posPts = {}; for (const [id, p] of Object.entries(started)) posPts[pos(id)] = (posPts[pos(id)] || 0) + p;
    // lineup
    const left = rows.map(a => ({ w: a.w, left: a.opt - a.pts }));
    // waiver wire
    const moved = [...new Set([...Object.keys(x.adds), ...Object.keys(x.drops)])];
    const jojoId = top(moved, id => (x.adds[id] || 0) + (x.drops[id] || 0) + (x.adds[id] || 0) / 100);
    const catches = Object.keys(x.adds).map(id => ({ id, w: x.addWeek[id], pts: sum(rows.filter(a => a.w >= x.addWeek[id]).map(a => a.sp[id] || 0)) }));
    const gone = x.dropLog.map(d => { const by = {}; for (const w2 of REG) if (w2 > d.w) for (const b of Object.values(W[w2])) if (b.rid !== rid && d.id in b.sp) by[b.rid] = (by[b.rid] || 0) + (b.sp[d.id] || 0);
      const to = top(Object.keys(by), r => by[r]); return { id: d.id, w: d.w, pts: sum(Object.values(by)), to: to ? T[to].team : null }; });
    const bestCatch = top(catches, c => c.pts), bestGone = top(gone, c => c.pts);
    const mine = dp.filter(p => p.rid === rid), nowIds = new Set(Object.keys(rows[rows.length - 1]?.pp || {}));
    const early = mine.filter(p => p.round <= Math.ceil(rounds / 2));

    S[rid] = { ...T[rid],
      rec: { w, l, t: games.length - w - l, pf: r2(pf), pa: r2(sum(games.map(a => a.oppPts))), streak,
        hi: (a => ({ w: a.w, pts: r2(a.pts) }))(top(rows, a => a.pts)), lo: (a => ({ w: a.w, pts: r2(a.pts) }))(top(rows, a => -a.pts)) },
      draft: mine.length ? { first: pickOut(mine[0]), best: pickOut(top(mine.filter(p => p.pts > 0), p => p.posDraft - p.posFinish + p.pick / 1000)),
        worst: pickOut(top(early, p => p.posFinish - p.posDraft - p.pick / 1000)), kept: mine.filter(p => nowIds.has(p.id)).length, total: mine.length, pts: sum(mine.map(p => p.pts)) } : null,
      mvp: mvpId ? { ...pl(mvpId), pts: r2(started[mvpId]), share: pf ? Math.round(started[mvpId] / pf * 100) : 0, best: { w: mvpBest.w, pts: r2(mvpBest.sp[mvpId]) },
        single: single && single.id !== mvpId ? { ...pl(single.id), pts: r2(single.pts), w: single.w } : null, used: Object.keys(started).length } : null,
      posPts,
      tx: { moves: x.moves, adds: sum(Object.values(x.adds)), drops: sum(Object.values(x.drops)), trades: x.trades, failed: x.failed,
        jojo: jojoId && (x.adds[jojoId] || 0) + (x.drops[jojoId] || 0) >= 2 ? { ...pl(jojoId), adds: x.adds[jojoId] || 0, drops: x.drops[jojoId] || 0 } : null,
        first: x.first ? { ...pl(x.first.id), w: x.first.w } : null,
        catch: bestCatch && bestCatch.pts > 0 ? { ...pl(bestCatch.id), w: bestCatch.w, pts: r2(bestCatch.pts) } : null,
        gone: bestGone && bestGone.pts > 0 ? { ...pl(bestGone.id), w: bestGone.w, pts: r2(bestGone.pts), to: bestGone.to } : null,
        pickupPts: sum(catches.map(c => c.pts)) },
      bench: { left: r2(sum(left.map(a => a.left))), eff: sum(rows.map(a => a.opt)) ? pf / sum(rows.map(a => a.opt)) : 1, worst: (a => ({ w: a.w, left: r2(a.left) }))(top(left, a => a.left)),
        king: kingId && benched[kingId] > 0 ? { ...pl(kingId), pts: r2(benched[kingId]) } : null,
        winnable: games.filter(a => lost(a) && a.opt > a.oppPts).length, perfect: left.filter(a => a.left < 0.005).length, weeks: rows.length },
      luck: { wins: w + (games.length - w - l) / 2, exp: sum(games.map(a => a.beat)) / (n - 1), allW: sum(games.map(a => a.beat)), allL: games.length * (n - 1) - sum(games.map(a => a.beat)),
        robbed: games.filter(a => lost(a) && a.rank <= 2).length, gifted: games.filter(a => won(a) && a.rank >= n - 1).length },
      games: { bestWin: g(top(games.filter(won), a => a.pts - a.oppPts)), worstLoss: g(top(games.filter(lost), a => a.oppPts - a.pts)),
        closest: (a => a && ({ ...g(a), won: won(a) }))(top(games, a => -Math.abs(a.pts - a.oppPts))) },
    };
    S[rid].luck.diff = S[rid].luck.wins - S[rid].luck.exp;
  }

  // ---- league ranks ----
  const v = f => rid => f(S[rid]);
  const R = { table: rankBy(rids, v(s => s.rec.w + s.rec.t / 2 + s.rec.pf / 1e6)), pf: rankBy(rids, v(s => s.rec.pf)), pa: rankBy(rids, v(s => s.rec.pa)),
    moves: rankBy(rids, v(s => s.tx.moves)), left: rankBy(rids, v(s => s.bench.left)), eff: rankBy(rids, v(s => s.bench.eff)), luck: rankBy(rids, v(s => s.luck.diff)),
    draft: rankBy(rids, v(s => s.draft?.pts || 0)), pickup: rankBy(rids, v(s => s.tx.pickupPts)) };
  const posRank = {}; for (const p of new Set(rids.flatMap(r => Object.keys(S[r].posPts)))) posRank[p] = rankBy(rids, r => S[r].posPts[p] || 0);

  // ---- final places from the brackets, once the games are played ----
  const place = {}, inW = new Set((wb || []).flatMap(m => [m.t1, m.t2]).filter(Boolean)), lbTeams = new Set((lb || []).filter(m => m.r === 1).flatMap(m => [m.t1, m.t2]).filter(Boolean)).size;
  for (const m of wb || []) if (m.p && m.w && m.l) { place[m.w] = m.p; place[m.l] = m.p + 1; }
  for (const m of lb || []) { const w = pws + m.r - 1, a = (matchups[w] || []).find(x => x.roster_id === m.t1), b = (matchups[w] || []).find(x => x.roster_id === m.t2);
    if (!m.p || !a || !b || w > lastDone || !(a.points > 0 || b.points > 0)) continue;
    const [win, lose] = a.points >= b.points ? [m.t1, m.t2] : [m.t2, m.t1];
    if (TOILET_LOSER_ADVANCES) { place[lose] = n - m.p + 1; place[win] = n - m.p; } else { place[win] = n - lbTeams + m.p; place[lose] = n - lbTeams + m.p + 1; } }

  // ---- one type per team: the stat where the team stands out most, each type handed out once ----
  const z = f => { const xs = rids.map(r => f(S[r])), mean = sum(xs) / n, sd = Math.sqrt(sum(xs.map(x => (x - mean) ** 2)) / n) || 1; return Object.fromEntries(rids.map((r, i) => [r, (xs[i] - mean) / sd])); };
  const Z = { moves: z(s => s.tx.moves), luck: z(s => s.luck.diff), left: z(s => s.bench.left), draft: z(s => s.draft?.pts || 0), trades: z(s => s.tx.trades), pf: z(s => s.rec.pf), pa: z(s => s.rec.pa) };
  const cand = rids.flatMap(r => [['wuehler', Z.moves[r]], ['sturkopf', -Z.moves[r]], ['gluckspilz', Z.luck[r]], ['pechvogel', -Z.luck[r]], ['bankdirektor', Z.left[r]], ['fuchs', -Z.left[r]],
    ['fluesterer', S[r].draft ? Z.draft[r] : -9], ['tourist', S[r].draft ? -Z.draft[r] : -9], ['dealer', S[r].tx.trades >= 2 ? Z.trades[r] : -9], ['dampfwalze', Z.pf[r]], ['zielscheibe', Z.pa[r]]].map(([type, score]) => ({ r, type, score })));
  const typeOf = {}, taken = new Set();
  for (const c of cand.sort((a, b) => b.score - a.score)) if (!typeOf[c.r] && !taken.has(c.type)) { typeOf[c.r] = c.type; taken.add(c.type); }

  // ---- output ----
  const note = rank => 1 + Math.round((rank - 1) / Math.max(1, n - 1) * 5);
  const out = rids.map(rid => { const s = S[rid], pk = Object.keys(s.posPts);
    const strong = top(pk, p => -posRank[p][rid] + s.posPts[p] / 1e6), weak = top(pk, p => posRank[p][rid] - s.posPts[p] / 1e6);
    const grades = { draft: s.draft ? note(R.draft[rid]) : null, waiver: note(R.pickup[rid]), lineup: note(R.eff[rid]), points: note(R.pf[rid]) };
    const { posPts, ...rest } = s; delete rest.tx.pickupPts; if (rest.draft) delete rest.draft.pts;
    return { ...rest,
      rec: { ...s.rec, rank: R.table[rid], pfRank: R.pf[rid], paRank: R.pa[rid] },
      pos: pk.length ? { strong: { pos: strong, rank: posRank[strong][rid], pts: r2(s.posPts[strong]) }, weak: { pos: weak, rank: posRank[weak][rid], pts: r2(s.posPts[weak]) } } : null,
      tx: { ...rest.tx, rank: R.moves[rid] },
      bench: { ...s.bench, eff: Math.round(s.bench.eff * 100), rank: R.left[rid] },
      luck: { ...s.luck, wins: s.luck.wins, exp: r2(s.luck.exp), diff: r2(s.luck.diff), allW: Math.round(s.luck.allW), allL: Math.round(s.luck.allL), rank: R.luck[rid] },
      type: typeOf[rid], grades,
      final: place[rid] ? { place: place[rid] } : lastReg === pws - 1 && (wb || []).length ? { running: inW.has(rid) ? 'playoffs' : 'toilet' } : null };
  }).sort((a, b) => a.team.localeCompare(b.team, 'de'));

  // sanity: these fail the build instead of publishing nonsense
  const W_ = sum(out.map(u => u.rec.w)), L_ = sum(out.map(u => u.rec.l));
  if (W_ !== L_) throw new Error(`Wins (${W_}) and losses (${L_}) do not match.`);
  if (out.some(u => u.bench.left < -0.01 || !(u.rec.pf > 0))) throw new Error('A team has negative bench points or no points at all.');

  return { league: league.name, season: String(league.season), weeks: REG.length, teams: n, built: new Date().toISOString().slice(0, 10), users: out };
}

async function main() {
  const id = process.argv[2] || LEAGUE_ID;
  const get = async p => { const r = await fetch(API + p); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return r.json(); };
  const [league, users, rosters, state, wb, lb] = await Promise.all([get(`/league/${id}`), get(`/league/${id}/users`), get(`/league/${id}/rosters`), get('/state/nfl'), get(`/league/${id}/winners_bracket`), get(`/league/${id}/losers_bracket`)]);
  if (!league?.league_id) throw new Error(`League ${id} not found.`);
  const weeks = Array.from({ length: 18 }, (_, i) => i + 1), matchups = {}, transactions = {};
  await Promise.all(weeks.flatMap(w => [get(`/league/${id}/matchups/${w}`).then(d => { matchups[w] = d || []; }), get(`/league/${id}/transactions/${w}`).then(d => { transactions[w] = d || []; })]));
  const picks = league.draft_id ? await get(`/draft/${league.draft_id}/picks`) : [];
  const players = await get('/players/nfl');   // large. One call per build, as Sleeper asks.
  const data = compute({ league, users, rosters, state, matchups, transactions, picks, wb, lb, players });
  writeFileSync(new URL('./data.json', import.meta.url), JSON.stringify(data));
  console.log(`data.json written: ${data.league}, season ${data.season}, ${data.weeks} weeks, ${data.users.length} teams.`);
  console.log('Open index.html?user=<name> with one of: ' + data.users.map(u => u.user).join(', '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exit(1); });
