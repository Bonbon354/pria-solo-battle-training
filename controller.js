// pria-solo — original battle.training Armor controller (Season 3 aware).
// Ideas: Dijkstra flow-fields to every objective computed once in hello(),
// squad split across objectives by weight, focus fire on the weakest threat
// in range with velocity lead, per-kind range keeping, hull facing for armor,
// artillery splash safety, missile lock discipline, drone spotting at standoff.

const FP = 65536;
const FULL = 4096;

let R, M, SIDE, FIELDS = [], SPAWN = [0, 0], CENTRE = [0, 0];
let lastSeen = {}; // contact id -> {x,y,tick,kind}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
function passableAt(x, y) { return tilePassable(Math.floor(x / FP), Math.floor(y / FP)); }

// Dijkstra from a goal tile; cost of entering a tile = 1 / terrainSpeed.
function flowField(gx, gy) {
  const W = M.width, H = M.height, N = W * H;
  const d = new Float64Array(N).fill(Infinity);
  // snap goal to nearest passable tile (spiral out)
  let sx = gx, sy = gy;
  if (!tilePassable(sx, sy)) {
    outer: for (let r = 1; r < 12; r++)
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
        if (tilePassable(gx + dx, gy + dy)) { sx = gx + dx; sy = gy + dy; break outer; }
  }
  const heap = [sy * W + sx]; d[sy * W + sx] = 0;
  const push = (v) => { heap.push(v); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (d[heap[p]] <= d[heap[i]]) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = l + 1, m = i; if (l < heap.length && d[heap[l]] < d[heap[m]]) m = l; if (r < heap.length && d[heap[r]] < d[heap[m]]) m = r; if (m === i) break; const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m; } } return top; };
  while (heap.length) {
    const cur = pop(), cx = cur % W, cy = (cur / W) | 0, cd = d[cur];
    for (let k = 0; k < 4; k++) {
      const nx = cx + [1, -1, 0, 0][k], ny = cy + [0, 0, 1, -1][k];
      if (!tilePassable(nx, ny)) continue;
      const sp = R.terrainSpeed[M.terrain[ny * W + nx]] || 1;
      const nd = cd + 1 / sp;
      if (nd < d[ny * W + nx]) { d[ny * W + nx] = nd; push(ny * W + nx); }
    }
  }
  return d;
}

// desired heading following a flow field from (x,y); null when arrived/unreachable
function fieldHeading(field, x, y) {
  const W = M.width;
  const tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, M.height - 1);
  let best = field[ty * W + tx], bx = -1, by = -1;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!tilePassable(nx, ny)) continue;
    // no corner cutting through impassable diagonals
    if (dx && dy && (!tilePassable(tx + dx, ty) || !tilePassable(tx, ty + dy))) continue;
    const v = field[ny * W + nx] + (dx && dy ? 0.41 : 0);
    if (v < best) { best = v; bx = nx; by = ny; }
  }
  if (bx < 0) return null;
  return angleTo(x, y, bx * FP + FP / 2, by * FP + FP / 2);
}

const THREAT = { mbt: 5, missile: 5, artillery: 4, apc: 3, scout: 2, engineer: 2, drone: 1 };
function huntPoint(o) {
  let best = null, bt = -1;
  for (const id in lastSeen) {
    const s = lastSeen[id];
    if ((s.kind === "missile" || s.kind === "artillery") && o.tick - s.tick < 240 && s.tick > bt) { bt = s.tick; best = [s.x, s.y]; }
  }
  return best;
}
const IDEAL = { // [minTiles, maxTiles] preferred engagement band
  mbt: [13, 22], scout: [12, 17], apc: [9, 13], missile: [18, 34],
  artillery: [24, 48], engineer: [6, 10], drone: [22, 30],
};

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "drone"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side; lastSeen = {};
    CENTRE = [M.width * FP / 2, M.height * FP / 2];
    const sp = M.spawns[SIDE];
    SPAWN = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    FIELDS = (h.objectives || []).map(o => flowField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    if (!FIELDS.length) FIELDS.push(flowField(Math.floor(CENTRE[0] / FP), Math.floor(CENTRE[1] / FP)));
    FIELDS.push(flowField(sp[0], sp[1])); // last = spawn (retreat/resupply)
  },

  tick(o) {
    const orders = [];
    const objs = o.objectives || [];
    const centreOpens = R.centreOpensAt ?? 0;
    // remember contacts briefly for artillery/missile continuity
    for (const c of o.contacts) lastSeen[c.id] = { x: c.x, y: c.y, tick: o.tick, kind: c.kind, heading: c.heading, speed: c.speed };
    const alive = o.units.filter(u => u.alive);
    const ground = alive.filter(u => u.kind !== "drone");

    // objective assignment: heaviest open objective gets the two strongest hulls,
    // the rest split over the remaining objectives (nearest first).
    const open = objs.map((ob, i) => ({ ob, i })).filter(({ ob }) =>
      !(ob.owner === SIDE && ob.state === "held") &&
      !(centreOpens && o.tick < centreOpens && Math.abs(ob.x - CENTRE[0]) < 12 * FP && Math.abs(ob.y - CENTRE[1]) < 12 * FP));
    const assign = {};
    if (open.length && ground.length) {
      const byWeight = [...open].sort((a, b) => b.ob.weight - a.ob.weight);
      const strength = [...ground].sort((a, b) => (THREAT[b.kind] || 0) - (THREAT[a.kind] || 0));
      strength.forEach((u, idx) => {
        if (idx < 2) assign[u.id] = byWeight[0].i;
        else {
          let best = byWeight[0], bs = -1;
          for (const cand of open) {
            const s = cand.ob.weight * 30 / (10 + dist(u.x, u.y, cand.ob.x, cand.ob.y) / FP);
            if (s > bs) { bs = s; best = cand; }
          }
          assign[u.id] = best.i;
        }
      });
    }

    for (const u of alive) {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const ideal = IDEAL[u.kind] || [10, 18];

      // ---- target selection: focus fire, weakest threat we can actually hit
      let target = null, tScore = -Infinity, tDist = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y) / FP;
        const range = (spec.gun.maxRange || 0) / FP;
        let s = (THREAT[c.kind] || 1) * 10 - c.hpFrac / FP * 14 - d * 0.35;
        if (d <= range) s += 25;
        if (u.kind === "mbt" && c.kind === "drone" && R.season === "s3") s -= 60; // flat cannon passes under drones
        if (s > tScore) { tScore = s; target = c; tDist = d; }
      }
      const lead = (c, flightTicks) => {
        const rad = c.heading / FULL * 2 * Math.PI;
        return [c.x + Math.cos(rad) * c.speed * flightTicks, c.y + Math.sin(rad) * c.speed * flightTicks];
      };

      // ---- decide a movement goal
      let goalField = null, goalPoint = null, holdPosition = false;
      const myObjIdx = assign[u.id];
      const myObj = myObjIdx !== undefined ? objs[myObjIdx] : null;
      const insideObj = myObj && dist(u.x, u.y, myObj.x, myObj.y) <= (myObj.radius || 4 * FP);

      if (u.kind === "drone") {
        // spot from standoff: hover offset from the heaviest objective toward enemy side,
        // back off from anti-air kinds.
        const anchor = objs.length ? [...objs].sort((a, b) => b.weight - a.weight)[0] : { x: CENTRE[0], y: CENTRE[1] };
        goalPoint = [anchor.x + (CENTRE[0] - SPAWN[0]) * 0.12, anchor.y + (CENTRE[1] - SPAWN[1]) * 0.12];
        for (const c of o.contacts) {
          if ((c.kind === "scout" || c.kind === "apc") && dist(u.x, u.y, c.x, c.y) < 20 * FP)
            goalPoint = [u.x + (u.x - c.x), u.y + (u.y - c.y)];
        }
      } else if (u.ammo === 0) {
        goalField = FIELDS[FIELDS.length - 1]; // home to resupply
      } else if (u.hp / u.maxHp < 0.22 && target && tDist < 16 && u.kind !== "scout") {
        goalField = FIELDS[FIELDS.length - 1]; // crippled: fall back, keep shooting
      } else if (target && (target.kind === "missile" || target.kind === "artillery") && tDist > 12 && u.kind !== "drone") {
        goalPoint = [target.x, target.y]; // rush standoff weapons; sitting on a point under guided fire is death
      } else if (target && target.kind === "drone" && u.kind === "scout" && tDist > 10) {
        goalPoint = [target.x, target.y]; // scout is the anti-air gun: chase the spotter
      } else if (!target && u.kind !== "drone" && huntPoint(o)) {
        goalPoint = huntPoint(o); // hunt the last-seen missile/artillery that is shelling us unseen
      } else if (target && tDist < ideal[0]) {
        // too close: kite directly away, biased toward our objective
        const away = angleTo(target.x, target.y, u.x, u.y);
        const rad = away / FULL * 2 * Math.PI;
        goalPoint = [u.x + Math.cos(rad) * 10 * FP, u.y + Math.sin(rad) * 10 * FP];
        if (insideObj) holdPosition = true; // don't abandon a held point to kite
      } else if (target && tDist <= ideal[1] && (spec.gun.maxRange || 0) > 0) {
        holdPosition = true; // in band: stop, steady gun, front armor to target
      } else if (myObj) {
        goalField = FIELDS[myObjIdx];
        if (insideObj && !target) holdPosition = true;
      } else if (objs.length && open.length === 0) {
        holdPosition = true; // everything held: stay and score
      } else {
        goalField = FIELDS[0]; // heaviest-listed objective / centre fallback
      }

      // dodge incoming artillery
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP && inc.ticks < 30) {
          const a = angleTo(inc.x, inc.y, u.x, u.y), rad = a / FULL * 2 * Math.PI;
          goalPoint = [u.x + Math.cos(rad) * 8 * FP, u.y + Math.sin(rad) * 8 * FP];
          goalField = null; holdPosition = false;
        }
      }

      // ---- steering
      if (o.canMove && !holdPosition && (goalField || goalPoint)) {
        let want = goalField ? fieldHeading(goalField, u.x, u.y)
                             : angleTo(u.x, u.y, goalPoint[0], goalPoint[1]);
        if (want === null && goalPoint) want = angleTo(u.x, u.y, goalPoint[0], goalPoint[1]);
        if (want !== null && u.kind !== "drone") {
          // obstacle fan for direct-point goals / field edge cases
          if (!passableAt(u.x + Math.cos(want / FULL * 2 * Math.PI) * FP * 1.6,
                          u.y + Math.sin(want / FULL * 2 * Math.PI) * FP * 1.6)) {
            for (const off of [256, -256, 512, -512, 768, -768, 1024, -1024]) {
              const a = (want + off) & (FULL - 1), rad = a / FULL * 2 * Math.PI;
              if (passableAt(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
            }
          }
          // friendly separation
          for (const f of alive) {
            if (f.id === u.id || f.kind === "drone") continue;
            const d = dist(u.x, u.y, f.x, f.y);
            if (d > 0 && d < 3 * FP) {
              const away = angleTo(f.x, f.y, u.x, u.y);
              want = (want + Math.round(angDiff(want, away) * 0.45)) & (FULL - 1);
            }
          }
        }
        if (want !== null) {
          const dAng = angDiff(u.heading, want);
          order.steer = clamp(Math.round(dAng / spec.turnRate * FP), -FP, FP);
          const arrived = goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < 1.2 * FP;
          order.throttle = arrived ? 0 : (Math.abs(dAng) > 640 ? Math.round(FP * 0.25) : FP);
          if (u.blocked) { order.throttle = -Math.round(FP * 0.7); order.steer = (o.tick % 40 < 20) ? FP : -FP; }
        }
      } else if (holdPosition && target && u.kind !== "drone") {
        // face the threat: front armor + steady hull for dispersion-free shots
        const want = angleTo(u.x, u.y, target.x, target.y);
        const dAng = angDiff(u.heading, want);
        if (Math.abs(dAng) > 160) order.steer = clamp(Math.round(dAng / spec.turnRate * FP), -FP, FP);
        order.throttle = 0;
      }

      // ---- weapons
      if (target) {
        const mode = spec.gun.lockTicks ? "lock" : spec.gun.mode;
        if (mode === "direct") {
          const shellSpeed = spec.gun.shellSpeed || FP * 2;
          const aim = lead(target, dist(u.x, u.y, target.x, target.y) / shellSpeed);
          order.aimAt = [Math.round(aim[0]), Math.round(aim[1])];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= spec.gun.aimTolerance;
          const moving = Math.abs(order.throttle || 0) > FP * 0.5;
          if (u.reload === 0 && u.ammo !== 0 && aimed && tDist * FP <= spec.gun.maxRange && !(moving && tDist > 16))
            order.fire = true;
        } else if (mode === "indirect") {
          const flight = 40 + tDist * 1; // ~2s + 0.05s/tile at 20Hz
          const aim = lead(target, flight);
          const friendlyNear = alive.some(f => f.id !== u.id && dist(f.x, f.y, aim[0], aim[1]) < 4.5 * FP);
          if (u.reload === 0 && u.ammo !== 0 && !friendlyNear &&
              tDist * FP >= spec.gun.minRange && tDist * FP <= spec.gun.maxRange)
            order.fire = [Math.round(aim[0]), Math.round(aim[1])];
        } else if (mode === "lock") {
          order.target = target.id;
          const need = spec.gun.lockTicks || 40;
          if (u.reload === 0 && u.ammo !== 0 && u.lockTarget === target.id && u.lockTicks >= need &&
              tDist * FP >= (spec.gun.minRange || 0) && tDist * FP <= spec.gun.maxRange)
            order.fire = true;
        } else if (spec.secondary && u.reload2 === 0 && tDist * FP <= spec.secondary.maxRange) {
          order.fire = true;
        }
      } else if (u.kind === "missile") {
        // keep lock building on the freshest remembered contact
        let bestId = 0, bestTick = -1;
        for (const id in lastSeen) if (lastSeen[id].tick > bestTick && o.tick - lastSeen[id].tick < 60) { bestTick = lastSeen[id].tick; bestId = +id; }
        if (bestId) order.target = bestId;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
