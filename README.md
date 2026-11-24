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

## Make a finished clip

`make_clip.py` does the whole job in one command. You say what kind of combo you want and how it should look; it picks one matching combo at random, takes its frames from the combo finder, and hands them to AlphaSolveVideo's [`slp2video`](../AlphaSolveVideo/docs/slp2video.md), which runs every step (the render, a 3D model in place of the stage, the composite, the CRT) and writes one finished video.

```sh
./make_clip.py --attacker puff,kirby,pichu,pikachu,yoshi --kills-only                      # a KO combo, stage drawn, transparent
./make_clip.py --attacker kirby --kills-only --characters-only --animelee --static-camera  # Animelee fighters only
./make_clip.py --attacker puff --kills-only --model logo --crt --format mp4                # on the logo stage, on a CRT
./make_clip.py --stage ps --min-damage 60 --keep-background -o "big combo.mov"             # the game as it looks
./make_clip.py --attacker pikachu --kills-only --dry-run       # say which combo and the command, but don't render
```

It needs `npm install` here (slippi-js, for the combos), Python 3.9 or newer, and the AlphaSolveVideo repo next to this one (or `--alphasolve DIR` / `$ALPHASOLVE_DIR`) with what `slp2video` needs: the headless Dolphin build and a Melee ISO; Blender for `--model` and `--crt`; the Animelee ISO for `--animelee`.

- **Which combo.** `--kills-only` keeps only combos that end in a KO. `--attacker`, `--victim`, `--stage`, `--min-moves`, `--max-repeat`, `--min-damage`, `--min-seconds`, `--max-seconds`, `--pad-before` and `--pad-after` mean what they do for `find_highlights.mjs`. `--seed N` makes the random pick repeatable.
- **How it looks.** Every other option goes to `slp2video` unchanged: `--characters-only` (or `--hide-stage`), `--keep-background`, `--model FILE` or `--model logo`, `--animelee`, `--static-camera`, `--crt` and its `--crt-*` options, `--bg-color`, `--format mov|mp4`, `--scale`, `--hud`/`--no-hud`, `--shy-guy-sprite`, `-o FILE` and the rest (`python3 ../AlphaSolveVideo/tools/slp2video/slp2video.py --help`). Options after a lone `--` go on to `slp2alpha render`.
- **Only combos it can render that way.** With the stage drawn (the default), only Battlefield and Dream Land, the stages whose background can be removed; with `--shy-guy-sprite`, Yoshi's Story; with `--model`, the six legal stages; with `--characters-only` or `--keep-background`, any stage. Of the 508 KO combos by the five characters here, 171 are on Battlefield or Dream Land.
- **Checked first.** The options are checked with `slp2video`'s own rules, and Blender, the model, the CRT renderer and the ISOs are looked for, before anything is scanned or rendered.
- **The scan.** The first time a set of requirements is used, the replays are scanned (15 seconds to 3 minutes). The matching combos are kept in `cache/`, so asking again picks instantly. A new download or a change to the finder triggers a new scan, and `--rescan` forces one. `cache/` can be deleted at any time.
- **Where it ends up.** `clips/<replay> frames A to B/` holds the finished video and `clip.json`: the combo that was picked, the output files and the exact `slp2video` command. With `-o FILE` the video goes there, and `FILE clip.json` beside it. `--out-dir` changes `clips/`.

The clip is the combo with 90 frames before and 60 after. On an M1, a 6-second clip took 16 s with the stage drawn, 39 s as Animelee at 2x, and 92 s on the moving-camera logo stage with the CRT (Blender 32 s, CRT 44 s).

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
