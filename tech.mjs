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
