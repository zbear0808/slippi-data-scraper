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

const SCRIPT = fileURLToPath(import.meta.url);

const USAGE = `Usage: node find_highlights.mjs [REPLAY_OR_FOLDER ...] [options]

Finds combos in Slippi replays (1v1, no CPUs) and writes the best ones to a JSON file, with the frames they
start and end on. Without a folder it scans data/ next to this script. A replay that is stored twice (the
dataset files every game under both characters) is scanned once.

Which combos
  --min-moves N      at least N moves landed; a move that hits several times, like Fox's drill, counts once (default 5)
  --max-repeat N     skip combos that land the same move more than N times in a row, which are wobbling, jab locks
                     and other infinites; 0 allows them (default 8)
  --min-damage N     at least N percent dealt (default 0)
  --min-seconds N    at least N seconds long (default: any length)
  --max-seconds N    at most N seconds long (default: any length)
  --kills-only       only combos that end in a KO
  --attacker NAMES   only combos by these characters, e.g. puff,kirby
  --victim NAMES     only combos on these characters
  --stage NAMES      only on these stages, e.g. battlefield,dl (also bf, fd, fod, ps, ys, or a full stage name)

Output
  -o, --out FILE     where to write the list (default highlights.json)
  --sort KEY         damage (default), moves, hits or seconds
  --top N            keep the best N; 0 keeps all (default 100)
  --pad-before N     frames before the combo that clipStart starts at (default 90)
  --pad-after N      frames after the combo that clipEnd stops at (default 60)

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
};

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

function analyze(file, options) {
  const game = new SlippiGame(readFileSync(file));
  const settings = game.getSettings();
  if (!settings || settings.players.length !== 2) return { skipped: "not a 1v1 game" };
  if (settings.players.some((p) => p.type !== 0)) return { skipped: "has a CPU player" };
  // computing the stats is most of the work, so skip games that can't contain what is wanted
  if (options.stages && !options.stages.includes(settings.stageId)) return { combos: 0, highlights: [] };
  const present = settings.players.map((p) => p.characterId);
  if (options.attackers && !present.some((id) => options.attackers.includes(id))) return { combos: 0, highlights: [] };
  if (options.victims && !present.some((id) => options.victims.includes(id))) return { combos: 0, highlights: [] };
  const stats = game.getStats();
  if (!stats) return { skipped: "no stats" };
  const metadata = game.getMetadata();
  const playerAt = (index) => settings.players.find((p) => p.playerIndex === index);

  const highlights = [];
  for (const combo of stats.combos) {
    // slippi-js's playerIndex is the player being hit
    const attacker = playerAt(combo.lastHitBy);
    const victim = playerAt(combo.playerIndex);
    if (!attacker || !victim || combo.moves.length < options.minMoves) continue;
    if (options.killsOnly && !combo.didKill) continue;
    const repeat = longestRepeat(combo.moves);
    if (repeat > options.maxRepeat) continue;
    if (options.attackers && !options.attackers.includes(attacker.characterId)) continue;
    if (options.victims && !options.victims.includes(victim.characterId)) continue;

    const endFrame = combo.endFrame ?? stats.lastFrame;
    const seconds = (endFrame - combo.startFrame) / 60;
    const endPercent = combo.endPercent ?? combo.currentPercent;
    const damage = round(endPercent - combo.startPercent);
    if (damage < options.minDamage || seconds < options.minSeconds || seconds > options.maxSeconds) continue;

    highlights.push({
      file: path.resolve(file),
      startFrame: combo.startFrame,
      endFrame,
      clipStart: Math.max(combo.startFrame - options.padBefore, Frames.FIRST + 1),
      clipEnd: Math.min(endFrame + options.padAfter, stats.lastFrame),
      lastFrame: stats.lastFrame,
      seconds: round(seconds),
      damage,
      startPercent: round(combo.startPercent),
      endPercent: round(endPercent),
      moves: combo.moves.length,
      longestRepeat: repeat,
      hits: combo.moves.reduce((sum, move) => sum + move.hitCount, 0),
      didKill: combo.didKill,
      attacker: describe(attacker, metadata),
      victim: describe(victim, metadata),
      stage: settings.stageId == null ? "Unknown" : stages.getStageName(settings.stageId),
      stageId: settings.stageId ?? null,
      moveList: combo.moves.map((move) => moves.getMoveShortName(move.moveId)),
    });
  }
  return { combos: stats.combos.length, highlights };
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
  console.log("   # damage moves hits  secs KO  attacker -> victim          frames         replay");
  for (const h of rows) {
    const file = path.basename(h.file);
    console.log(
      `${String(h.rank).padStart(4)} ${`${h.damage}%`.padStart(6)} ${String(h.moves).padStart(5)} ${String(h.hits).padStart(4)} ` +
        `${h.seconds.toFixed(1).padStart(5)} ${(h.didKill ? "KO" : "").padEnd(3)} ` +
        `${`${short(h.attacker)} -> ${short(h.victim)}`.padEnd(24)} ${`${h.startFrame}-${h.endFrame}`.padEnd(14)} ` +
        `${file.length > 44 ? `${file.slice(0, 43)}…` : file}`,
    );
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
        attacker: { type: "string" },
        victim: { type: "string" },
        stage: { type: "string" },
        out: { type: "string", short: "o", default: "highlights.json" },
        sort: { type: "string", default: "damage" },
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
  if (!(values.sort in SORTS)) throw new UsageError(`--sort must be one of: ${Object.keys(SORTS).join(", ")}`);
  const options = {
    minMoves: whole("min-moves", values["min-moves"], 5),
    maxRepeat: whole("max-repeat", values["max-repeat"], 8) || Infinity,
    minDamage: whole("min-damage", values["min-damage"], 0),
    minSeconds: whole("min-seconds", values["min-seconds"], 0),
    maxSeconds: whole("max-seconds", values["max-seconds"], Infinity),
    killsOnly: Boolean(values["kills-only"]),
    attackers: values.attacker && characterIds(values.attacker),
    victims: values.victim && characterIds(values.victim),
    stages: values.stage && stageIds(values.stage),
    padBefore: whole("pad-before", values["pad-before"], 90),
    padAfter: whole("pad-after", values["pad-after"], 60),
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
  const all = results.flatMap((r) => r.highlights ?? []).sort(
    (a, b) => SORTS[values.sort](a, b) || a.file.localeCompare(b.file) || a.startFrame - b.startFrame,
  );
  const kept = (top ? all.slice(0, top) : all).map((h, i) => ({ rank: i + 1, ...h }));
  mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(kept, null, 2)}\n`);

  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  const combos = results.reduce((sum, r) => sum + (r.combos ?? 0), 0);
  const scanned = results.length - failed.length - Object.values(skipped).reduce((a, b) => a + b, 0);
  const wrote = kept.length === all.length ? `all ${kept.length}` : `the best ${kept.length}`;
  console.error(
    `Scanned ${scanned} replays in ${seconds} s: ${combos} combos, ${all.length} match the filters. ` +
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
