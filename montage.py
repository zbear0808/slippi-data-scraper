#!/usr/bin/env python3
"""Cut KO combos into a montage on a beat grid: every clip lasts a multiple of 4 beats and cuts just after its KO.

    ./montage.py                                         # 8 clips: Kirby, Puff, Yoshi, Pichu; Animelee on the logo
    ./montage.py --clips 12 --bpm 120 --seed 3
    ./montage.py --beats 8,16 --tail-beats 0.5 --dry-run # only say which combos and where the cuts are

Defaults: KO combos by Kirby, Jigglypuff, Yoshi or Pichu on the six legal stages, rendered by slp2video in 16:9 as Animelee
fighters on the gudemami logo stage (--model logo --animelee), no CRT, with the heart as the Shy Guys' sprite on
Yoshi's Story. Each clip is the shortest allowed length (--beats, 8 first) that holds the whole combo; it ends
--tail-beats after the KO, so every cut lands on a beat. Options this script doesn't know go to slp2video, after
the defaults (e.g. --scale 3 for 2560x1440).
"""

from __future__ import annotations

import argparse
import json
import random
import shlex
import shutil
import subprocess
import sys
import time
from fractions import Fraction
from pathlib import Path

import make_clip as mc

FPS = 60  # slp2video labels its videos exactly 60 fps
HEART = Path("~/Documents/Blender/CRT_Project/assets/shared/gudemami/gudemami_heart.png")
DEFAULT_LOOK = ["--model", "logo", "--animelee", "--widescreen"]
FIRST_PLAYABLE = 0  # frame 0 is "GO"; earlier frames are the countdown


def build_parser():
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], allow_abbrev=False,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    g = p.add_argument_group("which combos")
    g.add_argument("--attacker", default="kirby,puff,yoshi,pichu",
                   help="(default: kirby,puff,yoshi,pichu; any for every character)")
    g.add_argument("--victim", metavar="NAMES")
    g.add_argument("--stage", default="bf,dl,fd,ps,fod,ys", help="(default: the six legal stages)")
    g.add_argument("--min-moves", type=mc.count, metavar="N")
    g.add_argument("--min-damage", type=mc.count, metavar="N")
    g.add_argument("--clips", type=int, default=8, help="how many clips (default 8)")
    g.add_argument("--seed", type=int, help="make the pick repeatable")
    g.add_argument("--exclude", action="append", default=[], metavar="REPLAY",
                   help="leave out this replay (its file name, with or without .slp; repeatable)")
    g.add_argument("--not-from", action="append", default=[], metavar="DIR",
                   help="leave out every replay a montage folder used (its montage.json; repeatable)")
    t = p.add_argument_group("timing")
    t.add_argument("--bpm", type=Fraction, default=Fraction(140), help="tempo (default 140)")
    t.add_argument("--beats", default="8,12,16",
                   help="clip lengths allowed, in beats, shortest first; multiples of 4 (default 8,12,16)")
    t.add_argument("--tail-beats", type=Fraction, default=Fraction(1),
                   help="how long after the KO each clip cuts (default 1 beat)")
    t.add_argument("--lead-frames", type=int, default=20, help="at least this many frames before the first hit")
    o = p.add_argument_group("output")
    o.add_argument("--no-default-look", action="store_true",
                   help=f"don't start from {' '.join(DEFAULT_LOOK)}: only the slp2video options given")
    o.add_argument("--shy-guy-sprite", default=str(HEART), help="Yoshi's Story's Shy Guys (default: the heart)")
    o.add_argument("--out-dir", default=str(mc.HERE / "montages"), help="(default: montages/)")
    o.add_argument("--name", help="the montage's folder name (default: the time)")
    o.add_argument("--data", default=str(mc.HERE / "data"))
    o.add_argument("--alphasolve", metavar="DIR", help="the AlphaSolveVideo repo (main branch)")
    o.add_argument("--reuse", metavar="DIR", action="append", default=[],
                   help="a montage folder whose clips are copied instead of rendered again, where the replay, the "
                        "frames and the slp2video command are the same (repeatable)")
    o.add_argument("--rescan", action="store_true")
    o.add_argument("--dry-run", action="store_true")
    return p


def lengths(text):
    out = sorted(int(b) for b in text.split(","))
    if not out or any(b <= 0 or b % 4 for b in out):
        raise mc.Fail(f"--beats {text}: give multiples of 4, e.g. 8,12,16")
    return out


def frame_at(beats: Fraction, bpm: Fraction) -> int:
    """The video frame a beat falls on, counted from the montage's start (rounded, so tempos that don't divide 60 fps
    don't drift)."""
    return round(beats * 60 * FPS / bpm)


def fit(combo, allowed, args, at_beat: Fraction):
    """The clip's frames for this combo, if it fits one of the allowed lengths: (start, end, beats)."""
    tail = frame_at(args.tail_beats, args.bpm)
    end = combo["endFrame"] + tail
    if end > combo["lastFrame"] - 1:
        return None
    need = end - (combo["startFrame"] - args.lead_frames) + 1
    for beats in allowed:
        frames = frame_at(at_beat + beats, args.bpm) - frame_at(at_beat, args.bpm)
        if frames >= need and end - frames + 1 >= FIRST_PLAYABLE:
            return end - frames + 1, end, beats
    return None


def pick(combos, n, allowed, args):
    """Round-robin over the attackers, in a random order, one combo per replay."""
    rng = random.Random(args.seed)
    by_char = {}
    for c in combos:
        by_char.setdefault(c["attacker"]["character"], []).append(c)
    for pool in by_char.values():
        rng.shuffle(pool)
    order = list(by_char)
    rng.shuffle(order)
    chosen, used, at = [], set(), Fraction(0)
    # round-robin over the attackers; each one's next clip is one of its combos that fits the shortest length
    progress = True
    while len(chosen) < n and progress:
        progress = False
        for char in order:
            if len(chosen) >= n:
                break
            best = None
            for c in by_char[char]:
                if Path(c["file"]).name in used:
                    continue
                cut = fit(c, allowed, args, at)
                if cut and (best is None or cut[2] < best[1][2]):
                    best = (c, cut)
            if best:
                c, cut = best
                by_char[char].remove(c)
                chosen.append((c, *cut, at))
                used.add(Path(c["file"]).name)
                at += cut[2]
                progress = True
    return chosen


def concat(sv, parts, out: Path):
    """Join the clips, each trimmed (or held on its last frame) to exactly its length on the grid."""
    import composite
    ffmpeg = sv.locate.find_ffmpeg()
    inputs, graph = [], []
    for i, (video, frames) in enumerate(parts):
        inputs += ["-i", str(video)]
        # the renders leave the colour space unset, which ffmpeg 9 on Linux won't convert; they are BT.709
        graph.append(f"[{i}:v]setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,"
                     f"format=yuva444p10le,settb=1/{FPS},setpts=N,tpad=stop_mode=clone:stop=5,"
                     f"trim=end_frame={frames},setpts=N,setsar=1[v{i}]")
    graph.append("".join(f"[v{i}]" for i in range(len(parts))) + f"concat=n={len(parts)}:v=1:a=0,fps={FPS}[out]")
    head = [ffmpeg, "-nostdin", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(graph), "-map", "[out]",
            "-r", str(FPS)]
    for codec in composite.encoders(ffmpeg, "mov", alpha=True):
        done = subprocess.run(head + codec + [str(out)], capture_output=True, text=True)
        if done.returncode == 0:
            break
    else:
        raise mc.Fail(f"ffmpeg concat failed:\n{done.stderr[-600:]}")
    preview = out.with_suffix(".mp4")
    # setsar=1: the picture is already 16:9 (or 73:60) in square pixels; nothing should squeeze it on playback
    subprocess.run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(out), "-filter_complex",
                    "[0]split[a][b];[a]drawbox=c=black:t=fill[bg];[bg][b]overlay,setsar=1,format=yuv420p",
                    "-c:v", "libx264", "-crf", "16", "-preset", "medium", str(preview)], check=True)
    return preview


def look_matches(video: Path, cmd) -> bool:
    """Whether a render's name has this command's look: slp2video names its output after the options."""
    name = video.name
    return (("animelee" in name) == ("--animelee" in cmd) and ("widescreen" in name) == ("--widescreen" in cmd)
            and ("shy guy sprite" in name) == ("--shy-guy-sprite" in cmd))


def reusable(folders, p):
    """A clip rendered before with the same replay, frames and options, from another montage's montage.json."""
    def key(cmd):
        cmd = list(cmd)
        i = cmd.index("--out-dir")
        return cmd[:i] + cmd[i + 2:]
    want = key(p["command"])
    for folder in folders:
        doc = Path(folder).expanduser() / "montage.json"
        if not doc.exists():  # an older run that stopped before writing it: go by the clip's folder name
            movs = sorted((Path(folder).expanduser() / p["dir"].name).glob("*.mov"))
            if movs and look_matches(movs[0], p["command"]):
                return movs[0]
            continue
        for clip in json.loads(doc.read_text())["clips"]:
            if key(clip["command"]) != want:
                continue
            if clip.get("video") and Path(clip["video"]).exists():
                return Path(clip["video"])
            movs = sorted(Path(clip["dir"]).glob("*.mov")) if clip.get("dir") else []
            if movs:  # rendered by a run that stopped before the end
                return movs[0]
    return None


def run(args, forwarded, passthrough):
    allowed = lengths(args.beats)
    root = Path(args.alphasolve or mc.os.environ.get("ALPHASOLVE_DIR") or mc.DEFAULT_ALPHASOLVE).expanduser().resolve()
    sprite = Path(args.shy_guy_sprite).expanduser().resolve()
    look = ([] if args.no_default_look else DEFAULT_LOOK) + forwarded
    video = mc.Video(mc.load_slp2video(root), mc.absolute_child_paths(look), passthrough)
    video.check_tools()
    finder = ["--kills-only", "--stage", args.stage]
    if args.attacker.lower() not in ("any", "all", ""):
        finder += ["--attacker", args.attacker]
    for flag, value in (("--victim", args.victim), ("--min-moves", args.min_moves), ("--min-damage", args.min_damage)):
        if value is not None:
            finder += [flag, str(value)]
    combos = [c for c in mc.find_combos(Path(args.data).expanduser().resolve(), finder, args.rescan)
              if c.get("didKill") and video.fits(c.get("stageId"))]
    excluded = {Path(e).stem for e in args.exclude}
    for folder in args.not_from:
        doc = Path(folder).expanduser() / "montage.json"
        if not doc.exists():
            raise mc.Fail(f"--not-from: no montage.json in {folder}")
        excluded |= {Path(c["combo"]["file"]).stem for c in json.loads(doc.read_text())["clips"]}
    combos = [c for c in combos if Path(c["file"]).stem not in excluded]
    chosen = pick(combos, args.clips, allowed, args)
    if not chosen:
        raise mc.Fail(f"none of the {len(combos)} KO combos fit {allowed} beats at {args.bpm} bpm")

    folder = Path(args.out_dir).expanduser().resolve() / (args.name or time.strftime("montage %Y-%m-%d %H%M%S"))
    total = sum(beats for *_, beats, _ in chosen)
    print(f"{len(chosen)} clips from {len(combos)} KO combos, {total} beats at {args.bpm} bpm "
          f"({frame_at(Fraction(total), args.bpm) / FPS:.1f} s):", file=sys.stderr)
    plan = []
    for i, (c, start, end, beats, at) in enumerate(chosen, 1):
        frames = frame_at(at + beats, args.bpm) - frame_at(at, args.bpm)
        print(f"  {i}. beat {float(at):g}, {beats} beats: {mc.describe(c)}\n     frames {start} to {end}", file=sys.stderr)
        clip_dir = folder / f"{i:02d} {Path(c['file']).stem} frames {start} to {end}"
        cmd = [sys.executable, str(Path(video.sv.__file__).resolve()), c["file"], "--start-frame", str(start),
               "--end-frame", str(end), "--out-dir", str(clip_dir), *video.argv]
        if c.get("stageId") == mc.YOSHIS_STORY:
            cmd += ["--shy-guy-sprite", str(sprite)]
        cmd += ["--", *passthrough] if passthrough else []
        plan.append(dict(combo=c, start=start, end=end, beats=beats, atBeat=float(at), frames=frames,
                         command=cmd, dir=clip_dir))
    if args.dry_run:
        for p in plan:
            print("  " + shlex.join(p["command"]))
        return 0

    folder.mkdir(parents=True)
    record = folder / "montage.json"

    def write_record():
        record.write_text(json.dumps({
            "bpm": str(args.bpm), "fps": FPS, "tailBeats": str(args.tail_beats), "seed": args.seed,
            "clips": [{**{k: v for k, v in p.items() if k not in ("dir", "video")}, "dir": str(p["dir"]),
                       "video": str(p["video"]) if p.get("video") else None} for p in plan],
        }, indent=2, default=str) + "\n")

    write_record()  # first the plan, so a run that fails can be picked up with --reuse
    parts = []
    for i, p in enumerate(plan, 1):
        print(f"\n=== clip {i}/{len(plan)} ===", file=sys.stderr)
        p["dir"].mkdir()
        old = reusable(args.reuse, p)
        if old:
            print(f"reusing {old}", file=sys.stderr)
            copy = p["dir"] / old.name
            shutil.copy2(old, copy)
            p["video"] = copy
            parts.append((copy, p["frames"]))
            continue
        code, outputs = mc.run_slp2video(p["command"])
        movs = [o for o in outputs if o.suffix == ".mov"] or sorted(p["dir"].glob("*.mov"))
        if code or not movs:
            raise mc.Fail(f"slp2video failed on clip {i} (exit code {code}); the others are in {folder}")
        p["video"] = movs[0]
        parts.append((movs[0], p["frames"]))
        write_record()
    out = folder / f"montage {args.bpm} bpm.mov"
    preview = concat(video.sv, parts, out)
    write_record()
    print(f"\n{out}\n{preview}\n{record}", file=sys.stderr)
    return 0


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    passthrough = []
    if "--" in argv:
        split = argv.index("--")
        argv, passthrough = argv[:split], argv[split + 1:]
    args, forwarded = build_parser().parse_known_args(argv)
    try:
        return run(args, forwarded, passthrough)
    except mc.Fail as error:
        print(f"error: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
