// Movement tech in a replay's frames: moonwalks, edge cancels into a hit, and chains of wavedashes and
// wavelands. find_highlights.mjs turns what these return into highlights.

import { State, framedata } from "@slippi/slippi-js";

const AERIAL_LANDINGS = { 0x46: "nair", 0x47: "fair", 0x48: "bair", 0x49: "upair", 0x4a: "dair" };
const isAerialLanding = (s) => s >= State.AERIAL_LANDING_START && s <= State.AERIAL_LANDING_END;
const isJumpOrAirDodge = (s) => s === State.AIR_DODGE || (s >= State.CONTROLLED_JUMP_START && s <= State.CONTROLLED_JUMP_END);

// a moonwalk with the opponent closer than this may be the two of them pushing each other
const MOONWALK_MIN_DISTANCE = 15;
// how far back it has to slide, and for how many frames
const MOONWALK_MIN_SLIDE = 6;
const MOONWALK_MIN_FRAMES = 3;
// a wavedash that slides less than this is one done in place, which isn't much to look at
const WAVE_MIN_SLIDE = 5;
// the next wavedash of a chain starts at most this many frames after the last one's landing ends
const WAVE_CHAIN_GAP = 40;
export const WAVE_CHAIN_MIN = 3;
// a hit this many frames after the tech counts as coming out of it
const HIT_WINDOW = 30;

// The states a player has had no say in since being hit: hitstun, tumble, thrown or grabbed, dying.
export const helpless = (s) =>
  (s >= State.DAMAGE_START && s <= State.DAMAGE_END) || s === State.DAMAGE_FALL ||
  (s >= 0xef && s <= 0xf3) || (s >= State.CAPTURE_START && s <= State.CAPTURE_END) || s <= State.DYING_END;

// Whether the victim, after the last hit of a KO punish, stayed helpless until the stock was gone, and the frame
// it went. A KO where they got control back (and then, say, missed their recovery) isn't really that move's.
export function killedBy(frames, victim, lastHit, until) {
  for (let f = lastHit + 1; f <= until + 1; f++) {
    const s = frames[f]?.players?.[victim]?.post?.actionStateId;
    if (s == null) continue;
    if (s <= State.DYING_END) return { clean: true, deathFrame: f };
    if (!helpless(s)) return { clean: false };
  }
  return { clean: false };
}

// The first frame within HIT_WINDOW after `from` that `a` damages `b`, unless `a` is hit first.
function hitAfter(frames, a, b, from) {
  const post = (i, f) => frames[f]?.players?.[i]?.post;
  const victimStart = post(b, from)?.percent ?? 0;
  const ownStart = post(a, from)?.percent ?? 0;
  for (let f = from + 1; f <= from + HIT_WINDOW; f++) {
    if ((post(a, f)?.percent ?? 0) > ownStart + 0.5) return null;
    const v = post(b, f);
    if (v && v.percent > victimStart + 0.5 && v.lastHitBy === a) return f;
  }
  return null;
}

// Everything `player` did in the game, as {kind, startFrame, endFrame, hitFrame, ...details}.
export function findTech(frames, player, opponent, wanted) {
  const numbers = Object.keys(frames).map(Number).sort((a, b) => a - b);
  const post = (f) => frames[f]?.players?.[player]?.post;
  const found = [];
  const waves = [];
  const recent = []; // the last frames: {f, s, x, y}
  let dash = null;

  for (let n = 0; n < numbers.length; n++) {
    const f = numbers[n];
    const p = post(f);
    if (p?.actionStateId == null) continue;
    const cur = { f, s: p.actionStateId, x: p.positionX, y: p.positionY, c: p.actionStateCounter, face: p.facingDirection };
    const prev = recent.at(-1);
    recent.push(cur);
    if (recent.length > 40) recent.shift();
    if (!prev) continue;
    const newAction = cur.s !== prev.s;

    // A wavedash or waveland: a special landing straight out of an air dodge (slippi-js's own test, which also
    // tells the two apart), followed to the end of the landing to see how far it slid.
    if (wanted.has("wave-chain") && newAction && cur.s === State.LANDING_FALL_SPECIAL && isJumpOrAirDodge(prev.s)) {
      const before = recent.slice(-16, -1);
      const dodge = before.findIndex((r) => r.s === State.AIR_DODGE);
      if (dodge !== -1 && new Set(before.map((r) => r.s)).size > 1) {
        const knee = before.findLastIndex((r) => r.s === State.ACTION_KNEE_BEND);
        const airborne = before.filter((r) => r.s > State.CONTROLLED_JUMP_START && r.s <= State.CONTROLLED_JUMP_END).length;
        const waveland = knee === -1 || (airborne >= 5 && Math.abs(cur.y - before[knee].y) > 0.1);
        let end = f;
        let endX = cur.x;
        let offEdge = false;
        for (let k = n + 1; k < numbers.length && k < n + 40; k++) {
          const q = post(numbers[k]);
          if (!q) break;
          if (q.actionStateId !== State.LANDING_FALL_SPECIAL) {
            offEdge = q.isAirborne === true;
            break;
          }
          end = numbers[k];
          endX = q.positionX;
        }
        const slide = Math.abs(endX - cur.x);
        if (slide >= WAVE_MIN_SLIDE && !offEdge) {
          waves.push({ waveland, startFrame: knee !== -1 ? before[knee].f : before[dodge].f, landFrame: f, endFrame: end, slide });
        }
      }
    }

    // An edge cancel: an aerial's landing lag cut short by sliding off an edge, sooner than an L-cancel would end
    // it (slippi-js's own test), with a hit straight after.
    if (wanted.has("edge-cancel") && newAction && isAerialLanding(prev.s) && (cur.s === State.FALL || cur.s === State.TEETER)) {
      let landing = 0;
      for (let k = recent.length - 2; k >= 0 && recent[k].s === prev.s; k--) landing++;
      const data = framedata.getAerialFrameData(p.internalCharacterId, AERIAL_LANDINGS[prev.s]);
      const hit = data && landing < data.lcancelledLandingLag ? hitAfter(frames, player, opponent, f) : null;
      if (hit) {
        found.push({
          kind: "edge-cancel", startFrame: recent.at(-2 - landing + 1).f, endFrame: hit, hitFrame: hit,
          aerial: AERIAL_LANDINGS[prev.s], landingFrames: landing, lCancelledLag: data.lcancelledLandingLag,
          detail: `${AERIAL_LANDINGS[prev.s]} edge cancelled after ${landing} frames of landing lag ` +
            `(${data.lcancelledLandingLag} with an L-cancel), hit ${hit - f} frames later`,
        });
      }
    }

    // A moonwalk: within one dash, moving forward and then sliding backward while still facing forward. (Dash
    // dance momentum is the other way round, backward first, so it doesn't count.)
    if (wanted.has("moonwalk")) {
      const sameDash = cur.s === State.DASH && prev.s === State.DASH && cur.face === prev.face && cur.c > prev.c;
      if (sameDash && dash) {
        const speed = (cur.x - prev.x) * cur.face;
        if (speed > 0.3 && dash.backFrames === 0) dash.forward++;
        else if (speed < -0.3 && dash.forward >= 2) {
          dash.slideStart ??= prev.f;
          dash.backFrames++;
          dash.back += -speed;
          dash.endFrame = f;
        }
      } else {
        if (dash && dash.backFrames >= MOONWALK_MIN_FRAMES && dash.back >= MOONWALK_MIN_SLIDE) {
          const apart = Math.abs((frames[dash.slideStart]?.players?.[opponent]?.post?.positionX ?? Infinity) - post(dash.slideStart).positionX);
          if (apart > MOONWALK_MIN_DISTANCE) {
            const hit = hitAfter(frames, player, opponent, dash.endFrame);
            found.push({
              kind: "moonwalk", startFrame: dash.startFrame, endFrame: hit ?? dash.endFrame, hitFrame: hit,
              slide: dash.back, slideFrames: dash.backFrames,
              detail: `slides back ${dash.back.toFixed(0)} units over ${dash.backFrames} frames` + (hit ? ", then hits" : ""),
            });
          }
        }
        dash = cur.s === State.DASH ? { startFrame: f, forward: 0, back: 0, backFrames: 0, slideStart: null } : null;
      }
    }
  }

  // chains: one wavedash or waveland after another
  let chain = [];
  for (const wave of [...waves, null]) {
    if (wave && chain.length && wave.startFrame - chain.at(-1).endFrame <= WAVE_CHAIN_GAP) {
      chain.push(wave);
      continue;
    }
    if (chain.length >= WAVE_CHAIN_MIN) {
      const last = chain.at(-1);
      const hit = hitAfter(frames, player, opponent, last.endFrame);
      const wavelands = chain.filter((w) => w.waveland).length;
      const distance = chain.reduce((sum, w) => sum + w.slide, 0);
      found.push({
        kind: "wave-chain", startFrame: chain[0].startFrame, endFrame: hit ?? last.endFrame, hitFrame: hit,
        chain: chain.length, wavedashes: chain.length - wavelands, wavelands, slide: distance,
        detail: `${chain.length} in a row (${chain.length - wavelands} wavedashes, ${wavelands} wavelands, ` +
          `${distance.toFixed(0)} units)` + (hit ? ", then hits" : ""),
      });
    }
    chain = wave ? [wave] : [];
  }
  return found;
}

// ---------------------------------------------------------------- moves in a combo, in detail

const AERIAL_NAMES = { 13: "nair", 14: "fair", 15: "bair", 16: "upair", 17: "dair" };
// a jump out of a move that lands this soon is a wavedash (the jump squat, the air dodge, the landing)
const WAVEDASH_MAX_FRAMES = 10;
// and it has to start this soon after the move's first hit to count as the move's
const WAVEDASH_OUT_WINDOW = 20;

// The frames within [from, to] where `player` lands a wavedash: a jump squat followed within 10 frames by a
// special landing, with only jumping and air dodging in between.
export function wavedashes(frames, player, from, to) {
  const out = [];
  for (let f = from; f <= to; f++) {
    const s = frames[f]?.players?.[player]?.post?.actionStateId;
    const before = frames[f - 1]?.players?.[player]?.post?.actionStateId;
    if (s !== State.ACTION_KNEE_BEND || before === State.ACTION_KNEE_BEND) continue;
    for (let g = f + 1; g <= f + WAVEDASH_MAX_FRAMES; g++) {
      const t = frames[g]?.players?.[player]?.post?.actionStateId;
      if (t === State.LANDING_FALL_SPECIAL) {
        out.push({ kind: "wavedash", startFrame: f, frame: g });
        break;
      }
      if (t == null || !(t === State.ACTION_KNEE_BEND || isJumpOrAirDodge(t))) break;
    }
  }
  return out;
}

// Each move of a combo or punish, with what its hits were: for aerials, whether they came from the move's
// strongest hitbox window or a weaker one (slippi-js's frame data: Fox's up-air kicks 5% on frames 8-9, 13% on
// 11-14), whether the attacker was falling or rising into the first hit, and whether they wavedashed out of it.
export function describeMoves(frames, attacker, victim, moves, endFrame) {
  const post = (i, f) => frames[f]?.players?.[i]?.post;
  return moves.map((move, i) => {
    const until = (moves[i + 1]?.frame ?? endFrame + 1) - 1;
    const hits = [];
    for (let f = move.frame; f <= until; f++) {
      const v = post(victim, f);
      const before = post(victim, f - 1);
      const a = post(attacker, f);
      if (v && before && a && v.percent > before.percent + 0.01 && v.stocksRemaining === before.stocksRemaining &&
          a.lastAttackLanded === move.moveId) {
        hits.push({ frame: f, counter: Math.round(a.actionStateCounter ?? -1), internal: a.internalCharacterId });
      }
    }
    if (!hits.length) hits.push({ frame: move.frame, counter: Math.round(post(attacker, move.frame)?.actionStateCounter ?? -1),
                                  internal: post(attacker, move.frame)?.internalCharacterId });

    let windows = null;
    const aerial = AERIAL_NAMES[move.moveId];
    const data = aerial && hits[0].internal != null ? framedata.getAerialFrameData(hits[0].internal, aerial) : null;
    if (data?.hitFrames?.length) {
      const damage = (w) => Math.max(...w.hitboxes.map((h) => data.hitboxes[h]?.damage ?? 0));
      const strongest = Math.max(...data.hitFrames.map(damage));
      windows = hits.map((h) => {
        const w = data.hitFrames.find((w) => h.counter >= w.start && h.counter <= w.end);
        return w ? (damage(w) < strongest ? "weak" : "strong") : "unknown";
      });
    }

    // the attacker's height over the two frames before the first hit (the hit itself freezes both in hitlag)
    const y1 = post(attacker, move.frame - 1)?.positionY;
    const y2 = post(attacker, move.frame - 2)?.positionY;
    const airborne = post(attacker, move.frame - 1)?.isAirborne !== false;
    const dy = y1 != null && y2 != null ? y1 - y2 : 0;
    const out = wavedashes(frames, attacker, move.frame, Math.min(until, move.frame + WAVEDASH_OUT_WINDOW) + WAVEDASH_MAX_FRAMES)
      .find((w) => w.startFrame <= Math.min(until, move.frame + WAVEDASH_OUT_WINDOW));
    return {
      frame: move.frame,
      moveId: move.moveId,
      hits: hits.length,
      windows,
      weak: windows ? windows.every((w) => w === "weak") : null,
      strong: windows ? windows.some((w) => w === "strong") : null,
      falling: airborne && dy < -0.01,
      rising: airborne && dy > 0.01,
      wavedash: Boolean(out),
      wavedashFrame: out?.frame ?? null,
    };
  });
}

// ---------------------------------------------------------------- --sequence

const MOVE_NAMES = {
  jab: [2, 3, 4], "rapid-jabs": [5], dash: [6], ftilt: [7], utilt: [8], dtilt: [9], fsmash: [10], usmash: [11],
  dsmash: [12], nair: [13], fair: [14], bair: [15], uair: [16], dair: [17], "neutral-b": [18], "side-b": [19],
  "up-b": [20], "down-b": [21], getup: [50, 51], pummel: [52], fthrow: [53], bthrow: [54], uthrow: [55],
  dthrow: [56], edge: [61, 62], throw: [53, 54, 55, 56], aerial: [13, 14, 15, 16, 17], any: null,
};
const ALIASES = { upair: "uair", "up-air": "uair", "dash-attack": "dash", "down-air": "dair", "forward-air": "fair",
                  "back-air": "bair", "neutral-air": "nair", "*": "any" };
const MODIFIERS = ["weak", "strong", "falling", "rising", "wd"];
const SPACIES = [2, 20]; // Fox and Falco, whose down-b is the shine

// "uair:weak:falling, shine*2, .., moonwalk" -> steps. A step is a move (with modifiers that must all hold), the
// shortcut `waveshine` (a shine wavedashed out of), `moonwalk` (the attacker moonwalks), or `..` (anything, or
// nothing, in between). `STEP*N` is N of that step in a row. Steps without `..` between them are back to back.
export function parseSequence(text) {
  const steps = [];
  for (const raw of text.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (raw === "..") {
      steps.push({ gap: true });
      continue;
    }
    const [body, times] = raw.split("*");
    const count = times === undefined ? 1 : Number(times);
    if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error(`"${raw}": the count after * must be 1 to 20`);
    let [name, ...mods] = body.split(":").map((s) => s.trim());
    name = ALIASES[name] ?? name;
    let step;
    if (name === "moonwalk") {
      if (mods.length) throw new Error(`"${raw}": moonwalk takes no modifiers`);
      step = { moonwalk: true };
    } else {
      if (name === "waveshine") {
        name = "shine";
        mods = [...new Set([...mods, "wd"])];
      }
      const shine = name === "shine";
      if (!shine && !(name in MOVE_NAMES)) {
        throw new Error(`unknown move "${name}" in --sequence; use one of: ${[...Object.keys(MOVE_NAMES), "shine", "waveshine", "moonwalk", ".."].join(", ")}`);
      }
      const bad = mods.filter((m) => !MODIFIERS.includes(m));
      if (bad.length) throw new Error(`unknown modifier ":${bad[0]}" in "${raw}"; use ${MODIFIERS.map((m) => `:${m}`).join(", ")}`);
      if (mods.includes("weak") && mods.includes("strong")) throw new Error(`"${raw}": a hit can't be both weak and strong`);
      const aerialsOnly = shine || !MOVE_NAMES[name] || MOVE_NAMES[name].some((id) => !(id in AERIAL_NAMES));
      if (aerialsOnly && (mods.includes("weak") || mods.includes("strong"))) {
        throw new Error(`"${raw}": :weak and :strong are for aerials (nair, fair, bair, uair, dair or aerial), whose hitbox ` +
          "windows are in the frame data");
      }
      if (mods.includes("falling") && mods.includes("rising")) throw new Error(`"${raw}": falling and rising at once`);
      step = { moveIds: shine ? [21] : MOVE_NAMES[name], shine, mods, label: body };
    }
    for (let i = 0; i < count; i++) steps.push(step);
  }
  if (!steps.some((s) => !s.gap)) throw new Error("--sequence has no steps");
  return steps;
}

const stepMatches = (step, event, attackerCharacter) => {
  if (step.moonwalk) return event.moonwalk === true;
  if (event.moonwalk) return false;
  if (step.moveIds && !step.moveIds.includes(event.moveId)) return false;
  if (step.shine && !SPACIES.includes(attackerCharacter)) return false;
  return step.mods.every((m) => (m === "wd" ? event.wavedash : event[m] === true));
};

// The frames of the first match of `steps` in `events` (moves and moonwalks in the order they happened), or null.
export function matchSequence(steps, events, attackerCharacter) {
  const at = (s, e) => {
    if (s === steps.length) return [];
    if (steps[s].gap) {
      for (let k = e; k <= events.length; k++) {
        const rest = at(s + 1, k);
        if (rest) return rest;
      }
      return null;
    }
    if (e >= events.length || !stepMatches(steps[s], events[e], attackerCharacter)) return null;
    const rest = at(s + 1, e + 1);
    return rest && [events[e].frame, ...rest];
  };
  for (let start = 0; start < events.length; start++) {
    const found = at(0, start);
    if (found) return found;
  }
  return null;
}
