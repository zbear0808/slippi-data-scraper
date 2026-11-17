# slippi-data-scraper

Slippi replays from the public dataset on Hugging Face, and a script that finds combos in them.

## Download replays

```sh
uv run download.py
```

Downloads the replays of the characters listed in `download.py` from [erickfm/slippi-public-dataset-v3.7](https://huggingface.co/datasets/erickfm/slippi-public-dataset-v3.7) into `data/<CHARACTER>/` (about 21 GB for Kirby, Jigglypuff, Pichu, Pikachu and Yoshi). Running it again resumes. The dataset files every game under both of its characters, so a game between two of the listed characters is on disk twice.

## Find combos

```sh
npm install
node find_highlights.mjs                 # scans data/, writes highlights.json
node find_highlights.mjs --kills-only --attacker puff,kirby --top 50 -o puff-kills.json
node find_highlights.mjs data/PICHU      # one folder, or one replay
node find_highlights.mjs --help          # every option
```

It uses `os.availableParallelism`, so it needs Node 18.14 or newer (tested on Node 26). Combos come from [slippi-js](https://github.com/project-slippi/slippi-js), the same ones the Slippi Launcher's stats show: a combo starts when a player is hit and ends when the opponent loses a stock, or goes more than 45 frames without being hit, grabbed, teching or knocked down. Only 1v1 games without CPU players are scanned, and a game stored twice is scanned once. The 8,900 unique replays here take about 3 minutes on 8 cores.

By default it keeps combos of at least 5 moves and skips the ones that repeat a single move more than 8 times in a row (Ice Climbers' pummel chains, jab locks, and other infinites). It writes the 100 with the most damage. Change that with `--min-moves`, `--max-repeat`, `--min-damage`, `--min-seconds`, `--max-seconds`, `--kills-only`, `--attacker`, `--victim`, `--stage`, `--sort` and `--top`. A search for one character or stage skips the other games without reading them, so `--attacker kirby` takes 15 seconds instead of 3 minutes.

Each entry in the JSON file looks like this:

```json
{
  "rank": 7,
  "file": "/Users/me/slippi-data-scraper/data/JIGGLYPUFF/Game_20190420T154212.slp",
  "startFrame": 3148,
  "endFrame": 3566,
  "clipStart": 3058,
  "clipEnd": 3566,
  "lastFrame": 3566,
  "seconds": 7,
  "damage": 110,
  "startPercent": 0,
  "endPercent": 110,
  "moves": 9,
  "longestRepeat": 1,
  "hits": 9,
  "didKill": true,
  "attacker": { "port": 4, "character": "Jigglypuff" },
  "victim": { "port": 3, "character": "Fox" },
  "stage": "Dream Land N64",
  "stageId": 28,
  "moveList": ["bair", "jab", "uthrow", "uair", "dash", "uair", "bair", "uair", "down-b"]
}
```

- `startFrame` and `endFrame` are the combo itself, in the replay's frame numbers (the first frame of a game is -123). It starts on the frame of the first hit. It ends on the frame of the KO, or when slippi-js decides it is over: 46 frames after the opponent was last hit, grabbed, teching or knocked down. A combo that is still going when the game ends stops at the last frame.
- `clipStart` and `clipEnd` are those frames with 90 frames before and 60 after (`--pad-before`, `--pad-after`), kept inside the replay. This is the range to render.
- `lastFrame` is the replay's last frame, which `clipEnd` stays within.
- `moves` counts moves landed, where a move that hits several times counts once. `hits` counts every hit.
- `damage` is the percent dealt. `attacker` and `victim` carry the player's name and connect code when the replay has them.

## Render a random clip

`make_clip.py` does the whole job: you say what kind of combo and what kind of render, it picks a random combo that fits and renders it to a transparent video.

```sh
./make_clip.py --attacker puff,kirby,pichu,pikachu,yoshi --kills-only --min-moves 6 --stage bf,dl
./make_clip.py --attacker kirby --hide-stage --static-camera --animelee
./make_clip.py --attacker puff --hide-stage --hide-effects --scale 2 --format mkv --seed 7
./make_clip.py --attacker pikachu --dry-run              # say which clip it would render, and how
./make_clip.py --attacker kirby --hide-stage -- --boot-timeout 300      # after "--": straight to slp2alpha render
```

It needs `npm install` (slippi-js, for the combos) and the AlphaSolveVideo repo next to this one (or `--slp2alpha DIR` / `$SLP2ALPHA_DIR`). It needs Python 3.9 or newer and nothing else.

- **Which combo.** `--attacker`, `--victim`, `--stage`, `--kills-only`, `--min-moves`, `--max-repeat`, `--min-damage`, `--min-seconds`, `--max-seconds`, `--pad-before` and `--pad-after` mean what they do for `find_highlights.mjs`. The first time you use a set of them, the replays are scanned (15 seconds to 3 minutes). The matching combos are kept in `cache/`, so asking again with the same requirements picks instantly. A new download or a change to the finder triggers a new scan, and `--rescan` forces one. `--seed N` makes the pick repeatable.
- **How to render.** `--hide-stage` (also `--characters-only`) draws no stage at all. `--hud`/`--no-hud`, `--hide-items`, `--hide-effects`, `--static-camera`, `--scale` and `--format` are slp2alpha's. `--animelee` renders with the Animelee cel-shaded skins; it needs the ISO that AlphaSolveVideo's `tools/animelee/build-iso.sh` builds, and looks better with `--scale 2`. `--iso` picks any other Melee ISO.
- **The stage.** With the stage drawn, only Battlefield and Dream Land can have their background removed, so only combos there are considered (and with `--animelee`, only Dream Land has been checked). With `--hide-stage` every stage works.
- **Where it ends up.** `clips/<replay> frames A to B/` holds the two videos (`fullTransparent` and `alphaMap`) and a `clip.json` with the combo that was picked and the exact command that rendered it. `--out-dir` changes `clips/`.

The clip is the combo with 90 frames before and 60 after (`--pad-before`, `--pad-after`), and rendering it takes about twice as long as it plays. `cache/` can be deleted at any time.

## Render a combo by hand

With the list made, `slp2alpha` in the AlphaSolveVideo repo renders just that range (see its `docs/clips.md`):

```sh
cd ../AlphaSolveVideo/tools/slp2alpha
jq -r '.[0] | [.file, .clipStart, .clipEnd] | @tsv' ../../../slippi-data-scraper/highlights.json |
  while IFS=$'\t' read -r file start end; do
    python3 -m slp2alpha render "$file" --characters-only --start-frame "$start" --end-frame "$end"
  done
```

Use `.[]` instead of `.[0]` for every entry, or `.[0:5][]` for the first five.
