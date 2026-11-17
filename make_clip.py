#!/usr/bin/env python3
"""Pick a random combo that fits the requirements and render it to a transparent video.

    ./make_clip.py --attacker puff --kills-only --min-moves 6 --hide-stage --static-camera
    ./make_clip.py --stage bf,dl --animelee --scale 2
    ./make_clip.py --attacker kirby --hide-stage --dry-run        # only say which clip it would render

The requirements go to find_highlights.mjs, which scans the replays (a minute or so, then cached in
cache/). One of the matching combos is picked at random and rendered with AlphaSolveVideo's slp2alpha.
Everything after "--" goes to `slp2alpha render` as it is.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FINDER = HERE / "find_highlights.mjs"
CACHE = HERE / "cache"
DEFAULT_SLP2ALPHA = HERE.parent / "AlphaSolveVideo" / "tools" / "slp2alpha"

EPILOG = """\
Which clips fit: a combo has to pass every requirement. Without --hide-stage the stage is drawn, and only
Battlefield and Dream Land can have their background removed, so only combos there are considered.

The Animelee ISO is looked for in --animelee-iso, then $ANIMELEE_ISO, then ~/Documents/games/*nimelee*.iso.
The slp2alpha folder is --slp2alpha, then $SLP2ALPHA_DIR, then ../AlphaSolveVideo/tools/slp2alpha.

Each render gets its own folder under --out-dir, with the two videos and a clip.json describing the combo.
"""


class Fail(Exception):
    pass


def count(text):
    try:
        number = int(text)
    except ValueError:
        number = -1
    if number < 0:
        raise argparse.ArgumentTypeError(f"{text!r} is not a whole number")
    return number


def build_parser():
    p = argparse.ArgumentParser(
        description=__doc__.split("\n\n")[0],
        epilog=EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        allow_abbrev=False,
    )
    g = p.add_argument_group("which clip")
    g.add_argument("--attacker", metavar="NAMES", help="characters landing the combo, e.g. puff,kirby")
    g.add_argument("--victim", metavar="NAMES", help="characters it lands on")
    g.add_argument("--stage", metavar="NAMES", help="stages, e.g. bf,dl,fd,ps,fod,ys")
    g.add_argument("--kills-only", action="store_true", help="only combos that end in a KO")
    g.add_argument("--min-moves", type=count, metavar="N", help="at least N moves landed (finder default: 5)")
    g.add_argument("--max-repeat", type=count, metavar="N", help="skip combos repeating one move more than N times in a row (finder default: 8)")
    g.add_argument("--min-damage", type=count, metavar="N", help="at least N percent")
    g.add_argument("--min-seconds", type=count, metavar="N", help="combo at least N seconds long")
    g.add_argument("--max-seconds", type=count, metavar="N", help="combo at most N seconds long")
    g.add_argument("--pad-before", type=count, metavar="N", help="frames of lead-in before the combo (finder default: 90)")
    g.add_argument("--pad-after", type=count, metavar="N", help="frames after it (finder default: 60)")
    g.add_argument("--seed", type=int, help="make the random pick repeatable")

    r = p.add_argument_group("how to render")
    r.add_argument("--hide-stage", "--characters-only", dest="characters_only", action="store_true",
                   help="don't draw the stage at all; works on every stage")
    r.add_argument("--hud", action=argparse.BooleanOptionalAction, default=None,
                   help="draw percents, stocks and the timer (default: on, off with --hide-stage)")
    r.add_argument("--hide-items", action="store_true", help="with --hide-stage: also hide items and projectiles")
    r.add_argument("--hide-effects", action="store_true", help="with --hide-stage: also hide hit sparks, dust and so on")
    r.add_argument("--static-camera", action="store_true", help="keep the camera still")
    r.add_argument("--scale", type=int, metavar="N", help="internal resolution multiplier (1 = 640x528)")
    r.add_argument("--format", metavar="FORMAT", help="output format (default: mov, ProRes 4444 with alpha)")
    r.add_argument("--animelee", action="store_true", help="render with the Animelee ISO")
    r.add_argument("--animelee-iso", metavar="PATH", help="where the Animelee ISO is")
    r.add_argument("--iso", metavar="PATH", help="render with this Melee ISO instead of the Slippi Launcher's")

    o = p.add_argument_group("other")
    o.add_argument("--out-dir", metavar="DIR", default=str(HERE / "clips"), help="default: clips/ next to this script")
    o.add_argument("--data", metavar="DIR", default=str(HERE / "data"), help="the replays (default: data/)")
    o.add_argument("--slp2alpha", metavar="DIR", help="AlphaSolveVideo's tools/slp2alpha")
    o.add_argument("--rescan", action="store_true", help="scan the replays again instead of using cache/")
    o.add_argument("--dry-run", action="store_true", help="pick a clip and show the render command, but don't render")
    return p


def finder_args(args):
    out = []
    for flag, value in (("--attacker", args.attacker), ("--victim", args.victim), ("--stage", args.stage),
                        ("--min-moves", args.min_moves), ("--max-repeat", args.max_repeat),
                        ("--min-damage", args.min_damage), ("--min-seconds", args.min_seconds),
                        ("--max-seconds", args.max_seconds), ("--pad-before", args.pad_before),
                        ("--pad-after", args.pad_after)):
        if value is not None:
            out += [flag, str(value)]
    return out + (["--kills-only"] if args.kills_only else [])


def data_fingerprint(root: Path):
    """How many replays there are, their total size and the newest modification time."""
    files = size = newest = 0
    pending = [str(root)]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                if entry.name.startswith("."):
                    continue
                if entry.is_dir():
                    pending.append(entry.path)
                elif entry.name.endswith(".slp"):
                    info = entry.stat()
                    files, size, newest = files + 1, size + info.st_size, max(newest, info.st_mtime_ns)
    return [files, size, newest]


def cache_path(data: Path, extra):
    try:
        slippi_js = json.loads((HERE / "node_modules/@slippi/slippi-js/package.json").read_text())["version"]
    except OSError:
        raise Fail("slippi-js isn't installed: run `npm install` in this folder") from None
    key = json.dumps({"finder": hashlib.sha1(FINDER.read_bytes()).hexdigest(), "slippi-js": slippi_js,
                      "data": str(data), "replays": data_fingerprint(data), "args": extra}, sort_keys=True)
    return CACHE / f"combos-{hashlib.sha1(key.encode()).hexdigest()[:16]}.json"


def scan(data: Path, extra, target: Path):
    node = shutil.which("node")
    if not node:
        raise Fail("node isn't installed (needed to read the replays)")
    CACHE.mkdir(exist_ok=True)
    partial = target.with_suffix(".tmp")
    print("Scanning the replays for matching combos; the result is kept in cache/.", file=sys.stderr)
    done = subprocess.run([node, str(FINDER), str(data), *extra, "--top", "0", "-o", str(partial)],
                          cwd=HERE, stdout=subprocess.DEVNULL)
    if done.returncode:
        raise Fail(f"find_highlights.mjs failed (exit code {done.returncode})")
    os.replace(partial, target)


def find_iso(args):
    if args.animelee and args.iso:
        raise Fail("--animelee and --iso both pick the ISO; use one")
    if args.iso:
        path = Path(args.iso).expanduser()
        if not path.is_file():
            raise Fail(f"--iso: {path} does not exist")
        return path.resolve()
    if not args.animelee:
        return None
    for given, what in ((args.animelee_iso, "--animelee-iso"), (os.environ.get("ANIMELEE_ISO"), "$ANIMELEE_ISO")):
        if given:
            path = Path(given).expanduser()
            if not path.is_file():
                raise Fail(f"{what}: {path} does not exist")
            return path.resolve()
    found = sorted((Path.home() / "Documents" / "games").glob("*nimelee*.iso"))
    if found:
        return found[0]
    raise Fail("can't find the Animelee ISO: pass --animelee-iso PATH or set ANIMELEE_ISO")


def load_slp2alpha(folder: Path):
    if not (folder / "slp2alpha" / "stages.py").is_file():
        raise Fail(f"slp2alpha isn't in {folder}: pass --slp2alpha DIR or set SLP2ALPHA_DIR")
    sys.path.insert(0, str(folder))
    from slp2alpha import config, solve, stages
    return config, solve, stages


def describe(clip):
    who = f"{clip['attacker']['character']} -> {clip['victim']['character']}"
    return (f"{who}{' (KO)' if clip['didKill'] else ''}, {clip['moves']} moves, {clip['damage']:g}%, "
            f"{clip['seconds']:g} s, {clip['stage']}")


def render_command(args, clip, folder: Path, iso):
    cmd = [sys.executable, "-m", "slp2alpha", "render", clip["file"],
           "--start-frame", str(clip["clipStart"]), "--end-frame", str(clip["clipEnd"]), "--out-dir", str(folder)]
    if args.characters_only:
        cmd.append("--characters-only")
    if args.hud is not None:
        cmd.append("--hud" if args.hud else "--no-hud")
    for on, flag in ((args.hide_items, "--hide-items"), (args.hide_effects, "--hide-effects"),
                     (args.static_camera, "--static-camera")):
        if on:
            cmd.append(flag)
    for value, flag in ((args.scale, "--scale"), (args.format, "--format"), (iso, "--iso")):
        if value is not None:
            cmd += [flag, str(value)]
    return cmd + args.render_extra


def new_folder(parent: Path, clip) -> Path:
    base = f"{Path(clip['file']).stem} frames {clip['clipStart']} to {clip['clipEnd']}"
    folder, n = parent / base, 2
    while folder.exists():
        folder, n = parent / f"{base} ({n})", n + 1
    folder.mkdir(parents=True)
    return folder


def run(args):
    if (args.hide_items or args.hide_effects) and not args.characters_only:
        raise Fail("--hide-items and --hide-effects need --hide-stage (with the stage drawn, items and effects stay)")
    iso = find_iso(args)
    slp2alpha = Path(args.slp2alpha or os.environ.get("SLP2ALPHA_DIR") or DEFAULT_SLP2ALPHA).expanduser().resolve()
    config, solve, stages = load_slp2alpha(slp2alpha)
    if args.scale is not None and args.scale not in config.EFB_SCALE_FOR:
        raise Fail(f"--scale must be one of {', '.join(map(str, sorted(config.EFB_SCALE_FOR)))}")
    if args.format is not None and args.format not in solve.FORMATS:
        raise Fail(f"--format must be one of {', '.join(sorted(solve.FORMATS))}")
    data = Path(args.data).expanduser().resolve()
    if not data.is_dir():
        raise Fail(f"{data} is not a folder of replays")

    extra = finder_args(args)
    cached = cache_path(data, extra)
    if args.rescan or not cached.exists():
        scan(data, extra, cached)
    else:
        age = time.strftime("%Y-%m-%d %H:%M", time.localtime(cached.stat().st_mtime))
        print(f"Using the scan from {age} (--rescan to redo it).", file=sys.stderr)
    clips = json.loads(cached.read_text())
    found = len(clips)
    if not args.characters_only:
        clips = [c for c in clips if stages.is_supported(c["stageId"])]
    if not clips:
        if found:
            raise Fail(f"{found} combos fit, but none are on a stage that can be rendered with the stage drawn "
                       f"({', '.join(stages.supported_stage_names())}); add --hide-stage")
        raise Fail("no combos fit those requirements; loosen them (a lower --min-moves or --min-damage, say)")

    clip = random.Random(args.seed).choice(clips)
    note = "" if len(clips) == found else f" ({found} before leaving out stages that can't be rendered with the stage drawn)"
    print(f"{len(clips)} combos fit{note}. Picked: {describe(clip)}", file=sys.stderr)
    print(f"  {Path(clip['file']).name}, combo frames {clip['startFrame']} to {clip['endFrame']}, "
          f"rendering {clip['clipStart']} to {clip['clipEnd']}", file=sys.stderr)

    out_parent = Path(args.out_dir).expanduser().resolve()
    if args.dry_run:
        print("Would run, in " + str(slp2alpha) + ":\n  " + shlex.join(render_command(args, clip, out_parent / "<new folder>", iso)))
        return 0
    folder = new_folder(out_parent, clip)
    cmd = render_command(args, clip, folder, iso)
    done = subprocess.run(cmd, cwd=slp2alpha, env={**os.environ, "PYTHONUNBUFFERED": "1"})
    videos = sorted(folder.glob("fullTransparent*")) + sorted(folder.glob("alphaMap*"))
    if done.returncode or not videos:
        if not any(folder.iterdir()):
            folder.rmdir()
        raise Fail(f"the render failed (exit code {done.returncode})")
    (folder / "clip.json").write_text(json.dumps({"clip": clip, "command": cmd, "combosThatFit": len(clips),
                                                  "seed": args.seed}, indent=2) + "\n")
    print(f"\nDone: {folder}", file=sys.stderr)
    for video in videos:
        print(f"  {video.name}", file=sys.stderr)
    return 0


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    extra = []
    if "--" in argv:
        split = argv.index("--")
        argv, extra = argv[:split], argv[split + 1:]
    args = build_parser().parse_args(argv)
    args.render_extra = extra
    try:
        return run(args)
    except Fail as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
