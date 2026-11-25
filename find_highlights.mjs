#!/usr/bin/env node
// Finds combos worth clipping in a folder of Slippi replays and writes them, with their start and end
// frames, to a JSON file. Run with --help for the options.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { Frames, SlippiGame, characters, moves, stages } from "@slippi/slippi-js";
import { TECH_STEPS, describeMoves, findTech, killedBy, matchSequence, parseSequence } from "./tech.mjs";

const SCRIPT = fileURLToPath(import.meta.url);

const USAGE = `Usage: node find_highlights.mjs [REPLAY_OR_FOLDER ...] [options]

Finds highlights in Slippi replays (1v1, no CPUs) and writes the best ones to a JSON file, with the frames
they start and end on. Without a folder it scans data/ next to this script. A replay that is stored twice (the
dataset files every game under both characters) is scanned once.

What kind (--type, one or more, comma separated; default combo)
  combo              a string of hits the opponent can't escape (slippi-js's combos)
  zero-to-death      one punish takes a whole stock, from 0%
  edgeguard          a KO punish that starts while the opponent is offstage (past the ledge or below it), and
                     ends before they stand on the stage again
  early-kill         a KO at a low percent (--kill-percent, default 60)
  comeback           the game-winning KO, by a player who was 2 or more stocks behind earlier in the game
  rare-kill          a KO with a move that character seldom kills with (--max-share), from 2 s before the last
                     hit to the KO
  moonwalk           sliding backward through a dash while still facing forward, 6 units or more
  edge-cancel        an aerial's landing lag cut short by sliding off an edge, straight into a hit
  all                every kind
zero-to-death, edgeguard, early-kill and comeback are punishes (slippi-js's conversions): they go on while the
opponent is recovering or out of stun for up to 45 frames, so they include the hits that finish an edgeguard. A
moment that is a combo and also one of these is listed once, over the punish's frames, with every kind it is.
rare-kill, moonwalk and edge-cancel are listed on their own, over their own (short) frames. For a combo with a
moonwalk or an edge cancel in the middle of it, use --with.

Which ones
  --min-moves N      at least N moves landed; a move that hits several times, like Fox's drill, counts once
                     (default 5 for combos, 1 for the other kinds)
  --max-repeat N     skip combos that land the same move more than N times in a row, which are wobbling, jab locks
                     and other infinites; 0 allows them (default 8)
  --min-damage N     at least N percent dealt (default 0)
                     (these three don't apply to moonwalk and edge-cancel)
  --min-seconds N    at least N seconds long (default: any length)
  --max-seconds N    at most N seconds long (default: any length)
  --kills-only       only combos that end in a KO (the other kinds always do)
  --kill-percent N   early-kill: the opponent's percent at the KO is at most N (default 60)
  --max-share PCT    rare-kill: the move is at most PCT percent of that character's KOs in the games scanned
                     (default 1); characters with fewer than 50 KOs there are left out
  --then-hit         moonwalk: only ones straight into a hit (within 30 frames, before being hit)
  --with TECH        only combos and punishes with this movement tech in the middle of them: between the first
                     hit and the last, by the player landing them. moonwalk or edge-cancel, or both with a comma
                     (either will do). Any length of combo will do (--min-moves still applies if given)
  --sequence STEPS   only combos and punishes with these moves in this order, e.g. "waveshine*2" or
                     "uair:weak:falling,shine" or "moonwalk,..,fsmash" (see Sequences below)
  --attacker NAMES   only combos by these characters, e.g. puff,kirby
  --victim NAMES     only combos on these characters
  --stage NAMES      only on these stages, e.g. battlefield,dl (also bf, fd, fod, ps, ys, or a full stage name)

Sequences (--sequence, steps separated by commas; steps next to each other are back to back)
  a move             jab ftilt utilt dtilt fsmash usmash dsmash nair fair bair uair dair neutral-b side-b
                     up-b down-b dash pummel fthrow bthrow uthrow dthrow; throw, aerial or any for a group
  shine              Fox's or Falco's down-b;  waveshine: a shine wavedashed out of (the same as shine:wd)
  :weak  :strong     an aerial's hits all came from a weaker hitbox window, or one from its strongest (from
                     slippi-js's frame data: Fox's uair kicks 5% on its frames 8-9, 13% on 11-14)
  :falling  :rising  the attacker was moving down, or up, into the move's first hit
  :wd                the attacker wavedashed out of the move (jump squat to landing in 10 frames, within 20)
  moonwalk           the attacker moonwalked (as --type moonwalk finds them)
  edge-cancel        the attacker edge cancelled an aerial (as --type edge-cancel finds them)
  ..                 anything, or nothing, in between
  STEP*N             N of that step in a row, e.g. waveshine*3
  With --sequence, any length of combo will do (--min-moves still applies if given), and rare-kill, moonwalk
  and edge-cancel aren't listed (they have no moves).

Output
  -o, --out FILE     where to write the list (default highlights.json)
  --sort KEY         damage, moves, hits, seconds, kill-percent (lowest first), or score (how unusual: rarest
                     kill, longest moonwalk, quickest edge cancel); default damage, or score when every kind
                     asked for is rare-kill, moonwalk or edge-cancel
  --top N            keep the best N; 0 keeps all (default 100)
  --pad-before N     frames before the highlight that clipStart starts at (default 90; 30 for the four kinds above)
  --pad-after N      frames after it that clipEnd stops at (default 60; 30 for the four kinds above)

Other
  --jobs N           worker threads (default: number of cores - 1)
  --limit N          only scan the first N replays (0: all)
  -h, --help
`;

const SORTS = {
  damage: (a, b) => b.damage - a.damage || b.moves - a.moves,
  moves: (a, b) => b.moves - a.moves || b.damage - a.damage,
  hits: (a, b) => b.hits - a.hits || b.damage - a.damage,
  seconds: (a, b) => b.seconds - a.seconds || b.damage - a.damage,
  "kill-percent": (a, b) => (a.killPercent ?? Infinity) - (b.killPercent ?? Infinity) || b.damage - a.damage,
  score: (a, b) => (b.percentile ?? -Infinity) - (a.percentile ?? -Infinity) || (b.score ?? 0) - (a.score ?? 0),
};

const TYPES = ["combo", "zero-to-death", "edgeguard", "early-kill", "comeback", "rare-kill", "moonwalk", "edge-cancel"];
// kinds that are a moment of their own, not a combo or punish: listed apart, short clips, sorted by score
const SHORT_KINDS = ["rare-kill", "moonwalk", "edge-cancel"];
const TECH_KINDS = ["moonwalk", "edge-cancel"];
// what slippi-js counts as a move but isn't one to show off a KO with
const NOT_KILL_MOVES = new Set(["edge", "edge-slow", "getup", "getup-slow", "misc", "unknown"]);
const RARE_KILL_LEAD = 120;
const RARE_KILL_MIN_KOS = 50;

// The ledges of the legal stages, (x, y) of the right one (the left is at -x), as tools/logo-stage/stagedata.py
// in AlphaSolveVideo reads them from the stage files on a Melee 1.02 ISO.
const LEDGES = {
  2: [63.348, 0.624],
  3: [87.75, 0],
  8: [56, -3.5],
  28: [77.271, 0.009],
  31: [68.4, 0],
  32: [85.566, 0],
};
// below the ledge by more than this counts as offstage, even between the ledges (under the stage)
const BELOW_LEDGE = 5;

class UsageError extends Error {}

const longestRepeat = (list) => {
  let longest = 0;
  let run = 0;
  list.forEach((move, i) => {
    run = i > 0 && move.moveId === list[i - 1].moveId ? run + 1 : 1;
    longest = Math.max(longest, run);
  });
  return longest;
};

const SHORT_NAMES = new Map(characters.getAllCharacters().map((c) => [c.name, c.shortName]));
const round = (x) => Math.round(x * 10) / 10;
const norm = (s) => s.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");

const STAGE_ALIASES = {
  2: ["Fountain of Dreams", "fod", "fountain"],
  3: ["Pokemon Stadium", "ps", "stadium"],
  8: ["Yoshi's Story", "ys", "yoshis"],
  28: ["Dream Land", "dl"],
  31: ["Battlefield", "bf"],
  32: ["Final Destination", "fd"],
};

function describe(player, metadata) {
  const names = metadata?.players?.[player.playerIndex]?.names;
  const name = names?.netplay || player.displayName || player.nametag;
  const code = names?.code || player.connectCode;
  return {
    port: player.port,
    character: player.characterId == null ? "Unknown" : characters.getCharacterName(player.characterId),
    ...(name && { name }),
    ...(code && { code }),
  };
}

// Who lost the game (every one of their stocks), the frame of the KO that took the last one, and how many stocks
// the winner was behind at the worst point. null when the game didn't end on stocks (a quit-out, the timer).
function gameWinner(settings, stats) {
  const kos = stats.stocks.filter((stock) => stock.endFrame != null).sort((a, b) => a.endFrame - b.endFrame);
  const losers = settings.players.filter((p) => kos.filter((k) => k.playerIndex === p.playerIndex).length >= (p.startStocks ?? 4));
  if (losers.length !== 1) return null;
  const loser = losers[0].playerIndex;
  let lostByLoser = 0;
  let lostByWinner = 0;
  let deficit = 0;
  for (const ko of kos) {
    if (ko.playerIndex === loser) lostByLoser++;
    else lostByWinner++;
    deficit = Math.max(deficit, lostByWinner - lostByLoser);
  }
  return { loser, lastKoFrame: kos.filter((k) => k.playerIndex === loser).at(-1).endFrame, deficit };
}

function analyze(file, options) {
  const game = new SlippiGame(readFileSync(file));
  const settings = game.getSettings();
  if (!settings || settings.players.length !== 2) return { skipped: "not a 1v1 game" };
  if (settings.players.some((p) => p.type !== 0)) return { skipped: "has a CPU player" };
  // computing the stats is most of the work, so skip games that can't contain what is wanted
  if (options.stages && !options.stages.includes(settings.stageId)) return { combos: 0, kos: 0, highlights: [] };
  const present = settings.players.map((p) => p.characterId);
  if (options.attackers && !present.some((id) => options.attackers.includes(id))) return { combos: 0, kos: 0, highlights: [] };
  if (options.victims && !present.some((id) => options.victims.includes(id))) return { combos: 0, kos: 0, highlights: [] };
  const stats = game.getStats();
  if (!stats) return { skipped: "no stats" };
  const metadata = game.getMetadata();
  const playerAt = (index) => settings.players.find((p) => p.playerIndex === index);

  const frames = game.getFrames();
  const ledge = LEDGES[settings.stageId];
  const offstage = (index, frame) => {
    const post = frames[frame]?.players?.[index]?.post;
    if (!ledge || post?.positionX == null || post?.positionY == null) return false;
    return Math.abs(post.positionX) > ledge[0] || post.positionY < ledge[1] - BELOW_LEDGE;
  };
  // standing on the stage again (or a platform), between the ledges: the edgeguard failed, whatever came next
  const landed = (index, from, to) => {
    for (let frame = from; frame <= to; frame++) {
      const post = frames[frame]?.players?.[index]?.post;
      if (post?.isAirborne === false && !offstage(index, frame)) return true;
    }
    return false;
  };
  const winner = gameWinner(settings, stats);
  const pads = (types) => (types.every((t) => SHORT_KINDS.includes(t))
    ? [options.padBefore ?? 30, options.padAfter ?? 30] : [options.padBefore ?? 90, options.padAfter ?? 60]);
  // each player's moonwalks and edge cancels over the whole game, found once and only when asked for
  const techCache = new Map();
  const techOf = (player, opponent) => {
    if (!techCache.has(player)) techCache.set(player, findTech(frames, player, opponent, new Set(TECH_STEPS)));
    return techCache.get(player);
  };
  // the attacker's tech during a combo or punish: from its first hit to its end (techFrame is when the moonwalk's
  // slide ends, or the edge cancel drops off the edge)
  const techDuring = (punish, endFrame) =>
    techOf(punish.lastHitBy, punish.playerIndex).filter((t) => t.techFrame > punish.startFrame && t.techFrame <= endFrame);
  // the moves of a combo or punish (and the attacker's tech during it) that --sequence matches, or null
  const sequenceMatch = (punish, endFrame) => {
    const events = describeMoves(frames, punish.lastHitBy, punish.playerIndex, punish.moves, endFrame);
    if (options.sequence.some((step) => step.tech)) {
      for (const t of techDuring(punish, endFrame)) events.push({ tech: t.kind, frame: t.techFrame });
      events.sort((a, b) => a.frame - b.frame);
    }
    return matchSequence(options.sequence, events, playerAt(punish.lastHitBy)?.characterId);
  };
  // --with: the tech in the middle of a combo or punish, with a hit of it still to come after
  const techInMiddle = (punish, endFrame) => {
    const lastHit = punish.moves.at(-1)?.frame ?? -Infinity;
    return techDuring(punish, endFrame)
      .filter((t) => options.with.includes(t.kind) && t.techFrame < lastHit)
      .map((t) => ({ kind: t.kind, frame: t.techFrame, detail: t.detail.replace(/, then hits$/, "") }));
  };
  const entry = (punish, types, extra) => {
    // slippi-js's playerIndex is the player being hit
    const attacker = playerAt(punish.lastHitBy);
    const victim = playerAt(punish.playerIndex);
    if (!attacker || !victim) return null;
    const endFrame = punish.endFrame ?? stats.lastFrame;
    let matched = null;
    if (options.sequence) {
      matched = sequenceMatch(punish, endFrame);
      if (!matched) return null;
    }
    const tech = options.with ? techInMiddle(punish, endFrame) : null;
    if (tech && !tech.length) return null;
    const endPercent = punish.endPercent ?? punish.currentPercent;
    const [padBefore, padAfter] = pads(types);
    return {
      file: path.resolve(file),
      type: types[0],
      types,
      startFrame: punish.startFrame,
      endFrame,
      clipStart: Math.max(punish.startFrame - padBefore, Frames.FIRST + 1),
      clipEnd: Math.min(endFrame + padAfter, stats.lastFrame),
      lastFrame: stats.lastFrame,
      seconds: round((endFrame - punish.startFrame) / 60),
      damage: round(endPercent - punish.startPercent),
      startPercent: round(punish.startPercent),
      endPercent: round(endPercent),
      ...(punish.didKill && { killPercent: round(endPercent) }),
      moves: punish.moves.length,
      longestRepeat: longestRepeat(punish.moves),
      hits: punish.moves.reduce((sum, move) => sum + move.hitCount, 0),
      didKill: punish.didKill,
      ...extra,
      attacker: describe(attacker, metadata),
      victim: describe(victim, metadata),
      stage: settings.stageId == null ? "Unknown" : stages.getStageName(settings.stageId),
      stageId: settings.stageId ?? null,
      moveList: punish.moves.map((move) => moves.getMoveShortName(move.moveId)),
      ...(matched && { sequence: options.sequenceText, sequenceFrames: matched }),
      ...(tech && { tech }),
      attackerId: attacker.characterId,
      victimId: victim.characterId,
    };
  };

  // a highlight passes the filters on its own, as the kind it is: combos need 5 moves by default, the rest 1
  const passes = (h, isCombo) => {
    if (!h) return false;
    // with --sequence or --with, that is what makes it interesting, so any length of combo will do
    const minMoves = options.minMoves ?? (isCombo && !options.sequence && !options.with ? 5 : 1);
    if (h.moves < minMoves || h.longestRepeat > options.maxRepeat) return false;
    if (options.attackers && !options.attackers.includes(h.attackerId)) return false;
    if (options.victims && !options.victims.includes(h.victimId)) return false;
    return h.damage >= options.minDamage && h.seconds >= options.minSeconds && h.seconds <= options.maxSeconds;
  };
  const combos = !options.types.includes("combo") ? [] : stats.combos
    .filter((c) => !options.killsOnly || c.didKill)
    .map((c) => ({ source: c, h: entry(c, ["combo"], {}) }))
    .filter(({ h }) => passes(h, true));

  const listed = [];
  const merged = new Set();
  for (const punish of stats.conversions) {
    if (!punish.didKill) continue;
    const types = [];
    if (punish.startPercent < 1) types.push("zero-to-death");
    // offstage where the punish starts (the first hit or grab, not its first damage: a grab at the ledge that
    // throws the opponent off is a punish onstage), and never back on the stage before the KO
    if (offstage(punish.playerIndex, punish.startFrame) &&
        !landed(punish.playerIndex, punish.startFrame, punish.endFrame ?? stats.lastFrame)) types.push("edgeguard");
    if ((punish.endPercent ?? punish.currentPercent) <= options.killPercent) types.push("early-kill");
    const winning = Boolean(winner) && punish.playerIndex === winner.loser && Math.abs(punish.endFrame - winner.lastKoFrame) <= 1;
    if (winning && winner.deficit >= 2) types.push("comeback");
    const wanted = types.filter((type) => options.types.includes(type));
    if (!wanted.length) continue;
    const h = entry(punish, wanted, {
      openingType: punish.openingType,
      gameWinner: winning,
      ...(winning && { stocksBehind: winner.deficit }),
    });
    if (!passes(h, false)) continue;
    // a combo highlight inside this punish is the same moment: list it once, over the punish's frames
    const inside = combos.filter(({ source: c }) => c.playerIndex === punish.playerIndex &&
      c.startFrame >= punish.startFrame && c.startFrame <= h.endFrame);
    if (inside.length) h.types.push("combo");
    inside.forEach((c) => merged.add(c));
    listed.push(h);
  }
  for (const c of combos) if (!merged.has(c)) listed.push(c.h);

  // Every KO whose last hit really took the stock: the victim had no say from that hit to losing it. All of them
  // are counted, to tell how rare each move is; the ones that pass the filters may be rare-kill highlights,
  // which main() decides once it has the counts from every game.
  const kills = [];
  if (options.types.includes("rare-kill") && !options.sequence && !options.with) {
    for (const punish of stats.conversions) {
      const last = punish.moves.at(-1);
      if (!punish.didKill || !last) continue;
      const move = moves.getMoveShortName(last.moveId);
      const ko = killedBy(frames, punish.playerIndex, last.frame, punish.endFrame ?? stats.lastFrame);
      const attacker = playerAt(punish.lastHitBy);
      if (!ko.clean || !attacker || NOT_KILL_MOVES.has(move)) continue;
      kills.push([attacker.characterId, move]);
      const h = entry(punish, ["rare-kill"], { killMove: move, killMoveId: last.moveId, lastHitFrame: last.frame });
      if (!h) continue;
      const [padBefore, padAfter] = pads(["rare-kill"]);
      h.startFrame = Math.max(punish.startFrame, last.frame - RARE_KILL_LEAD);
      h.endFrame = ko.deathFrame;
      h.clipStart = Math.max(h.startFrame - padBefore, Frames.FIRST + 1);
      h.clipEnd = Math.min(h.endFrame + padAfter, stats.lastFrame);
      h.seconds = round((h.endFrame - h.startFrame) / 60);
      if (passes(h, false)) listed.push(h);
    }
  }

  const tech = new Set(options.sequence || options.with ? [] : options.types.filter((t) => TECH_KINDS.includes(t)));
  if (tech.size) {
    for (const player of settings.players) {
      const opponent = settings.players.find((p) => p !== player);
      if (options.attackers && !options.attackers.includes(player.characterId)) continue;
      if (options.victims && !options.victims.includes(opponent.characterId)) continue;
      for (const t of findTech(frames, player.playerIndex, opponent.playerIndex, tech)) {
        if (options.thenHit && t.kind !== "edge-cancel" && !t.hitFrame) continue;
        const seconds = round((t.endFrame - t.startFrame) / 60);
        if (seconds < options.minSeconds || seconds > options.maxSeconds) continue;
        const [padBefore, padAfter] = pads([t.kind]);
        const { kind, startFrame, endFrame, detail, ...details } = t;
        listed.push({
          file: path.resolve(file),
          type: kind,
          types: [kind],
          startFrame,
          endFrame,
          clipStart: Math.max(startFrame - padBefore, Frames.FIRST + 1),
          clipEnd: Math.min(endFrame + padAfter, stats.lastFrame),
          lastFrame: stats.lastFrame,
          seconds,
          damage: 0,
          moves: 0,
          didKill: false,
          score: techScore(t),
          detail,
          ...roundAll(details),
          attacker: describe(player, metadata),
          victim: describe(opponent, metadata),
          stage: settings.stageId == null ? "Unknown" : stages.getStageName(settings.stageId),
          stageId: settings.stageId ?? null,
          attackerId: player.characterId,
        });
      }
    }
  }

  const highlights = listed.map(({ victimId, ...out }) => out);
  return { combos: stats.combos.length, kos: stats.conversions.filter((c) => c.didKill).length, highlights, kills };
}

// how unusual a piece of movement tech is, for --sort score: the longer the moonwalk, and the more landing lag an
// edge cancel saved, the higher
function techScore(t) {
  if (t.kind === "moonwalk") return round(t.slide + (t.hitFrame ? 5 : 0));
  return t.lCancelledLag - t.landingFrames;
}

// Each scored highlight's place among those of its own kind (100: the best of them), so that a list of several
// kinds sorted by score takes the best of each in turn rather than all of whichever kind scores in bigger numbers.
function withPercentiles(list) {
  const byKind = new Map();
  for (const h of list) if (h.score != null) byKind.set(h.type, [...(byKind.get(h.type) ?? []), h.score]);
  for (const scores of byKind.values()) scores.sort((a, b) => a - b);
  return list.map((h) => {
    const scores = byKind.get(h.type);
    if (!scores) return h;
    let below = 0;
    let above = scores.length;
    while (below < above) {
      const mid = (below + above) >> 1;
      if (scores[mid] <= h.score) below = mid + 1;
      else above = mid;
    }
    return { ...h, percentile: round((100 * Math.max(0, below - 1)) / Math.max(1, scores.length - 1)) };
  });
}

const roundAll = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? round(v) : v]));

// Keep the rare-kill highlights whose move is at most maxShare percent of that character's KOs (counted over
// every game scanned), and score them by how rare it is.
function rareKills(results, maxShare) {
  const counts = new Map();
  for (const r of results) {
    for (const [character, move] of r.kills ?? []) {
      const moves = counts.get(character) ?? new Map();
      moves.set(move, (moves.get(move) ?? 0) + 1);
      counts.set(character, moves);
    }
  }
  const totals = new Map([...counts].map(([character, m]) => [character, [...m.values()].reduce((a, b) => a + b, 0)]));
  return (h) => {
    if (h.type !== "rare-kill") return h;
    const total = totals.get(h.attackerId) ?? 0;
    const times = counts.get(h.attackerId)?.get(h.killMove) ?? 0;
    const share = total ? times / total : 1;
    if (total < RARE_KILL_MIN_KOS || share * 100 > maxShare) return null;
    const name = SHORT_NAMES.get(h.attacker.character) ?? h.attacker.character;
    return {
      ...h,
      score: round(-Math.log(share)),
      killMoveCount: times,
      characterKOs: total,
      detail: `KO with ${h.killMove} at ${Math.round(h.killPercent)}%: ${times} of ${name}'s ${total} KOs in the games scanned`,
    };
  };
}

function findReplays(target) {
  if (!existsSync(target)) throw new UsageError(`${target} does not exist`);
  if (statSync(target).isFile()) return [target];
  return readdirSync(target, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(target, entry.name);
    if (entry.name.startsWith(".")) return [];
    if (entry.isDirectory()) return findReplays(full);
    return entry.isFile() && entry.name.endsWith(".slp") ? [full] : [];
  });
}

function dropDuplicates(files) {
  const groups = new Map();
  for (const file of files) {
    const key = `${path.basename(file)}:${statSync(file).size}`;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  const keep = [];
  for (const group of groups.values()) {
    const seen = new Set();
    for (const file of group) {
      const digest = group.length === 1 ? file : createHash("sha1").update(readFileSync(file)).digest("hex");
      if (!seen.has(digest)) keep.push(file);
      seen.add(digest);
    }
  }
  return keep.sort();
}

function characterIds(list) {
  const all = characters.getAllCharacters();
  const lookup = new Map(all.flatMap((c) => [[norm(c.name), c.id], [norm(c.shortName), c.id]]));
  return list
    .split(",")
    .filter((name) => name.trim())
    .map((name) => {
      const id = lookup.get(norm(name));
      if (id === undefined) {
        throw new UsageError(`unknown character "${name.trim()}"; use one of: ${all.map((c) => c.shortName).join(", ")}`);
      }
      return id;
    });
}

function highlightTypes(list) {
  const asked = list.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  const out = asked.includes("all") ? TYPES : asked;
  const unknown = out.filter((t) => !TYPES.includes(t));
  if (unknown.length || !out.length) {
    throw new UsageError(`unknown --type "${unknown.join(",") || list}"; use one or more of: ${TYPES.join(", ")}, all`);
  }
  return [...new Set(out)];
}

function stageIds(list) {
  const lookup = new Map(stages.getStages().map((stage) => [norm(stage.name), stage.id]));
  for (const [id, names] of Object.entries(STAGE_ALIASES)) for (const name of names) lookup.set(norm(name), Number(id));
  return list
    .split(",")
    .filter((name) => name.trim())
    .map((name) => {
      const id = lookup.get(norm(name));
      if (id === undefined) {
        const legal = Object.values(STAGE_ALIASES).map(([full, short]) => `${full} (${short})`);
        throw new UsageError(`unknown stage "${name.trim()}"; use one of: ${legal.join(", ")}`);
      }
      return id;
    });
}

function techList(text) {
  const asked = [...new Set(text.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean))];
  const unknown = asked.filter((t) => !TECH_STEPS.includes(t));
  if (unknown.length || !asked.length) {
    throw new UsageError(`unknown --with "${unknown.join(",") || text}"; use ${TECH_STEPS.join(" or ")}, or both with a comma`);
  }
  return asked;
}

function sequenceSteps(text) {
  try {
    return parseSequence(text);
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function whole(name, value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} needs a whole number, got "${value}"`);
  return n;
}

function scan(files, options, jobs, onProgress) {
  return new Promise((resolve, reject) => {
    const results = [];
    let next = 0;
    let running = Math.min(jobs, files.length);
    const feed = (worker) => worker.postMessage(next < files.length ? files[next++] : null);
    for (let i = 0; i < running; i++) {
      const worker = new Worker(SCRIPT, { workerData: options });
      worker.on("message", (result) => {
        results.push(result);
        onProgress(results.length);
        feed(worker);
      });
      worker.on("error", reject);
      worker.on("exit", () => {
        if (--running === 0) resolve(results);
      });
      feed(worker);
    }
  });
}

function printTable(rows) {
  const short = (p) => SHORT_NAMES.get(p.character) ?? p.character;
  console.log("   # kind                damage moves  secs  KO at  attacker -> victim     frames        replay");
  for (const h of rows) {
    const file = path.basename(h.file);
    const kind = h.types.join(",");
    console.log(
      `${String(h.rank).padStart(4)} ${(kind.length > 19 ? `${kind.slice(0, 18)}…` : kind).padEnd(19)} ` +
        `${(h.detail && !h.moves ? "" : `${h.damage}%`).padStart(6)} ${(h.detail && !h.moves ? "" : String(h.moves)).padStart(5)} ` +
        `${h.seconds.toFixed(1).padStart(5)} ` +
        `${(h.didKill ? `${Math.round(h.killPercent)}%` : "").padStart(6)}  ` +
        `${`${short(h.attacker)} -> ${short(h.victim)}`.padEnd(22)} ${`${h.startFrame}-${h.endFrame}`.padEnd(13)} ` +
        `${file.length > 40 ? `${file.slice(0, 39)}…` : file}`,
    );
    if (h.detail) console.log(`${" ".repeat(10)}${h.detail}`);
    for (const t of h.tech ?? []) console.log(`${" ".repeat(10)}${t.kind} at frame ${t.frame}: ${t.detail}`);
  }
}

function parseCommandLine() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        "min-moves": { type: "string" },
        "max-repeat": { type: "string" },
        "min-damage": { type: "string" },
        "min-seconds": { type: "string" },
        "max-seconds": { type: "string" },
        "kills-only": { type: "boolean" },
        type: { type: "string", default: "combo" },
        "kill-percent": { type: "string" },
        "max-share": { type: "string" },
        "then-hit": { type: "boolean" },
        sequence: { type: "string" },
        with: { type: "string" },
        attacker: { type: "string" },
        victim: { type: "string" },
        stage: { type: "string" },
        out: { type: "string", short: "o", default: "highlights.json" },
        sort: { type: "string" },
        top: { type: "string" },
        "pad-before": { type: "string" },
        "pad-after": { type: "string" },
        jobs: { type: "string" },
        limit: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
}

async function main() {
  const { values, positionals } = parseCommandLine();
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const types = highlightTypes(values.type);
  for (const flag of ["sequence", "with"]) {
    if (values[flag] !== undefined && types.every((t) => SHORT_KINDS.includes(t))) {
      throw new UsageError(`--${flag} looks at combos and punishes; rare-kill, moonwalk and edge-cancel aren't ` +
        "(use --type combo, or another kind with moves)");
    }
  }
  values.sort ??= types.every((t) => SHORT_KINDS.includes(t)) ? "score" : "damage";
  if (!(values.sort in SORTS)) throw new UsageError(`--sort must be one of: ${Object.keys(SORTS).join(", ")}`);
  const maxShare = values["max-share"] === undefined ? 1 : Number(values["max-share"]);
  if (!(maxShare > 0 && maxShare <= 100)) throw new UsageError(`--max-share needs a percent above 0, got "${values["max-share"]}"`);
  const options = {
    types,
    killPercent: whole("kill-percent", values["kill-percent"], 60),
    thenHit: Boolean(values["then-hit"]),
    sequence: values.sequence === undefined ? undefined : sequenceSteps(values.sequence),
    sequenceText: values.sequence,
    with: values.with === undefined ? undefined : techList(values.with),
    minMoves: values["min-moves"] === undefined ? undefined : whole("min-moves", values["min-moves"]),
    maxRepeat: whole("max-repeat", values["max-repeat"], 8) || Infinity,
    minDamage: whole("min-damage", values["min-damage"], 0),
    minSeconds: whole("min-seconds", values["min-seconds"], 0),
    maxSeconds: whole("max-seconds", values["max-seconds"], Infinity),
    killsOnly: Boolean(values["kills-only"]),
    attackers: values.attacker && characterIds(values.attacker),
    victims: values.victim && characterIds(values.victim),
    stages: values.stage && stageIds(values.stage),
    padBefore: whole("pad-before", values["pad-before"], undefined),
    padAfter: whole("pad-after", values["pad-after"], undefined),
  };
  const top = whole("top", values.top, 100);
  const jobs = whole("jobs", values.jobs, Math.max(1, availableParallelism() - 1)) || 1;

  const targets = positionals.length ? positionals : [path.join(path.dirname(SCRIPT), "data")];
  const found = targets.flatMap(findReplays);
  const unique = dropDuplicates(found);
  const limit = whole("limit", values.limit, 0);
  const files = limit ? unique.slice(0, limit) : unique;
  if (!files.length) throw new UsageError(`no .slp files found in ${targets.join(", ")}`);
  console.error(`${files.length} replays to scan` + (found.length > unique.length ? ` (${found.length - unique.length} duplicate copies left out)` : ""));

  const started = Date.now();
  let shown = 0;
  const results = await scan(files, options, jobs, (done) => {
    if (Date.now() - shown < 500 && done < files.length) return;
    shown = Date.now();
    const eta = ((Date.now() - started) / done) * (files.length - done) / 1000;
    process.stderr.write(`\r  ${done}/${files.length} replays, about ${Math.ceil(eta)} s left   `);
  });
  process.stderr.write("\n");

  const failed = results.filter((r) => r.error);
  const skipped = {};
  for (const r of results) if (r.skipped) skipped[r.skipped] = (skipped[r.skipped] ?? 0) + 1;
  const rare = rareKills(results, maxShare);
  const all = withPercentiles(results.flatMap((r) => r.highlights ?? []).map(rare).filter(Boolean).map(({ attackerId, ...h }) => h)).sort(
    (a, b) => SORTS[values.sort](a, b) || a.file.localeCompare(b.file) || a.startFrame - b.startFrame,
  );
  const kept = (top ? all.slice(0, top) : all).map((h, i) => ({ rank: i + 1, ...h }));
  mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(kept, null, 2)}\n`);

  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  const combos = results.reduce((sum, r) => sum + (r.combos ?? 0), 0);
  const kos = results.reduce((sum, r) => sum + (r.kos ?? 0), 0);
  const scanned = results.length - failed.length - Object.values(skipped).reduce((a, b) => a + b, 0);
  const wrote = kept.length === all.length ? `all ${kept.length}` : `the best ${kept.length}`;
  console.error(
    `Scanned ${scanned} replays in ${seconds} s: ${combos} combos and ${kos} KO punishes, ${all.length} highlights ` +
      `match (${options.types.join(", ")}). ` +
      (kept.length ? `Wrote ${wrote}, sorted by ${values.sort}, to ${values.out}.` : `Wrote an empty list to ${values.out}.`),
  );
  for (const [reason, count] of Object.entries(skipped)) console.error(`  skipped ${count}: ${reason}`);
  if (failed.length) {
    console.error(`  ${failed.length} replays could not be read:`);
    for (const r of failed.slice(0, 5)) console.error(`    ${path.basename(r.file)}: ${r.error}`);
  }
  printTable(kept.slice(0, 15));
  return 0;
}

function workerMain() {
  parentPort.on("message", (file) => {
    if (file === null) {
      parentPort.close();
      return;
    }
    try {
      parentPort.postMessage({ file, ...analyze(file, workerData) });
    } catch (error) {
      parentPort.postMessage({ file, error: error.message });
    }
  });
}

if (isMainThread) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof UsageError ? `error: ${error.message}` : error);
      process.exit(error instanceof UsageError ? 2 : 1);
    },
  );
} else {
  workerMain();
}
