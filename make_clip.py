#!/usr/bin/env python3
"""Pick a random combo that fits the requirements and turn it into a finished video with slp2video.

    ./make_clip.py --attacker puff --kills-only --characters-only --animelee
    ./make_clip.py --type edgeguard,early-kill --attacker kirby --keep-background
    ./make_clip.py --type moonwalk,edge-cancel --attacker yoshi,pikachu --then-hit --keep-background
    ./make_clip.py --with moonwalk,edge-cancel --attacker puff,pikachu --keep-background   # tech mid-combo
    ./make_clip.py --attacker fox --sequence "waveshine*2" --characters-only
    ./make_clip.py --attacker fox --sequence "uair:weak:falling,..,shine" --keep-background
    ./make_clip.py --attacker kirby --kills-only --model logo --crt --format mp4
    ./make_clip.py --stage bf,dl --min-damage 60 --dry-run        # only say which clip and command

The options for the combo are this script's. Every other option goes to AlphaSolveVideo's slp2video
(tools/slp2video/slp2video.py --help lists them), which runs the render, the model, the composite and the CRT,
and writes one finished file. The replays are scanned for matching combos by find_highlights.mjs the first time
a set of requirements is used (15 seconds to 3 minutes), and the matches are kept in cache/.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FINDER = HERE / "find_highlights.mjs"
TECH = HERE / "tech.mjs"
CACHE = HERE / "cache"
DEFAULT_ALPHASOLVE = HERE.parent / "AlphaSolveVideo"
BATTLEFIELD, YOSHIS_STORY = 31, 8
KINDS = ("combo", "zero-to-death", "edgeguard", "early-kill", "comeback",
         "rare-kill", "moonwalk", "edge-cancel")
# slp2video hands these to slp2alpha, which runs in its own folder, so a relative path would break there
CHILD_PATH_FLAGS = ("--iso", "--dolphin", "--ffmpeg")

EPILOG = """\
slp2video's options, for how it looks (all of them: tools/slp2video/slp2video.py --help):
  --characters-only (or --hide-stage)  no stage     --keep-background  the game as it looks, opaque
  --model FILE / --model logo   a 3D model instead of the stage     --animelee   cel-shaded skins
  --static-camera   --crt   --bg-color HEX   --format mov|mp4   --scale N   --hud/--no-hud   -o FILE
Options after a lone "--" go on to slp2alpha render.

A combo is only picked where slp2video can render it the way you asked: with the stage drawn, Battlefield
and Dream Land (the stages whose background can be removed); with --shy-guy-sprite, Yoshi's Story; with
--model, the six legal stages; with --characters-only or --keep-background, any stage.

Each clip goes to its own folder under --out-dir: the finished video and clip.json (the combo, the command).
AlphaSolveVideo is --alphasolve, then $ALPHASOLVE_DIR, then ../AlphaSolveVideo.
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
    g = p.add_argument_group("which highlight")
    g.add_argument("--type", metavar="KINDS",
                   help="combo (default), zero-to-death, edgeguard, early-kill, comeback, rare-kill, moonwalk, "
                        "edge-cancel, or all; several with commas (find_highlights.mjs --help says what each is)")
    g.add_argument("--kill-percent", type=count, metavar="N", help="early-kill: KO at N percent or less (default: 60)")
    g.add_argument("--max-share", metavar="PCT",
                   help="rare-kill: the move is at most PCT percent of that character's KOs (default: 1)")
    g.add_argument("--then-hit", action="store_true", help="moonwalk: only ones straight into a hit")
    g.add_argument("--with", dest="with_tech", metavar="TECH",
                   help="combos with a moonwalk or an edge cancel in the middle (moonwalk, edge-cancel, or both "
                        "with a comma: either will do)")
    g.add_argument("--sequence", metavar="STEPS",
                   help='combos with these moves in this order, e.g. "waveshine*2", "uair:weak:falling,shine" or '
                        '"moonwalk,..,fsmash" (node find_highlights.mjs --help explains the steps)')
    g.add_argument("--attacker", metavar="NAMES", help="characters landing the combo, e.g. puff,kirby")
    g.add_argument("--victim", metavar="NAMES", help="characters it lands on")
    g.add_argument("--stage", metavar="NAMES", help="stages, e.g. bf,dl,fd,ps,fod,ys")
    g.add_argument("--kills-only", action="store_true", help="only combos that end in a KO")
    g.add_argument("--min-moves", type=count, metavar="N", help="at least N moves landed (default: 5 for combos, 1 otherwise)")
    g.add_argument("--max-repeat", type=count, metavar="N",
                   help="skip combos repeating one move more than N times in a row (default: 8; 0 allows them)")
    g.add_argument("--min-damage", type=count, metavar="N", help="at least N percent")
    g.add_argument("--min-seconds", type=count, metavar="N", help="combo at least N seconds long")
    g.add_argument("--max-seconds", type=count, metavar="N", help="combo at most N seconds long")
    g.add_argument("--pad-before", type=count, metavar="N",
                   help="frames of lead-in before the highlight (default: 90; 30 for rare-kill and the movement tech)")
    g.add_argument("--pad-after", type=count, metavar="N", help="frames after it (default: 60; 30 for those)")
    g.add_argument("--seed", type=int, help="make the random pick repeatable")

    o = p.add_argument_group("this script")
    o.add_argument("--hide-stage", action="store_true", help="the same as slp2video's --characters-only")
    o.add_argument("--out-dir", metavar="DIR", default=str(HERE / "clips"),
                   help="where each clip's folder goes (default: clips/ next to this script)")
    o.add_argument("--data", metavar="DIR", default=str(HERE / "data"), help="the replays (default: data/)")
    o.add_argument("--alphasolve", metavar="DIR", help="the AlphaSolveVideo repo")
    o.add_argument("--rescan", action="store_true", help="scan the replays again instead of using cache/")
    o.add_argument("--dry-run", action="store_true", help="pick a combo and show the command, but don't render")
    return p


def check_kinds(text):
    if text is None:
        return
    asked = [kind.strip().lower() for kind in text.split(",") if kind.strip()]
    unknown = [kind for kind in asked if kind not in KINDS + ("all",)]
    if unknown or not asked:
        raise Fail(f"unknown --type {','.join(unknown) or text!r}; use one or more of: {', '.join(KINDS)}, all")


TECH_NAMES = ("moonwalk", "edge-cancel")
SHORT_KINDS = ("rare-kill", "moonwalk", "edge-cancel")


def check_with(text, kinds):
    if text is None:
        return
    asked = [t.strip().lower() for t in text.split(",") if t.strip()]
    unknown = [t for t in asked if t not in TECH_NAMES]
    if unknown or not asked:
        raise Fail(f"unknown --with {','.join(unknown) or text!r}; use moonwalk or edge-cancel, or both with a comma")
    asked_kinds = [k.strip().lower() for k in (kinds or "combo").split(",") if k.strip()]
    if "all" not in asked_kinds and all(k in SHORT_KINDS for k in asked_kinds):
        raise Fail("--with looks at combos and punishes; rare-kill, moonwalk and edge-cancel aren't "
                   "(leave out --type, or use a kind with moves)")


def check_sequence(text):
    """--sequence is parsed by tech.mjs; ask it now rather than after the scan has started."""
    if text is None:
        return
    node = shutil.which("node")
    if not node:
        raise Fail("node isn't installed (needed to read the replays)")
    check = subprocess.run([node, "--input-type=module", "-e",
                            "import { parseSequence } from './tech.mjs';"
                            "try { parseSequence(process.argv[1]); } catch (e) { console.error(e.message); process.exit(2); }",
                            text], cwd=HERE, capture_output=True, text=True)
    if check.returncode:
        raise Fail(check.stderr.strip().splitlines()[-1] if check.stderr.strip() else f"--sequence {text!r} can't be read")


def finder_args(args):
    out = []
    for flag, value in (("--type", args.type), ("--kill-percent", args.kill_percent), ("--max-share", args.max_share),
                        ("--attacker", args.attacker), ("--victim", args.victim), ("--stage", args.stage),
                        ("--min-moves", args.min_moves), ("--max-repeat", args.max_repeat),
                        ("--min-damage", args.min_damage), ("--min-seconds", args.min_seconds),
                        ("--max-seconds", args.max_seconds), ("--pad-before", args.pad_before),
                        ("--pad-after", args.pad_after), ("--sequence", args.sequence), ("--with", args.with_tech)):
        if value is not None:
            out += [flag, str(value)]
    return out + (["--kills-only"] if args.kills_only else []) + (["--then-hit"] if args.then_hit else [])


# ---------------------------------------------------------------- the combos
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
    key = json.dumps({"finder": hashlib.sha1(FINDER.read_bytes() + TECH.read_bytes()).hexdigest(), "slippi-js": slippi_js,
                      "data": str(data), "replays": data_fingerprint(data), "args": extra}, sort_keys=True)
    return CACHE / f"combos-{hashlib.sha1(key.encode()).hexdigest()[:16]}.json"


def find_combos(data: Path, extra, rescan: bool):
    cached = cache_path(data, extra)
    if cached.exists() and not rescan:
        age = time.strftime("%Y-%m-%d %H:%M", time.localtime(cached.stat().st_mtime))
        print(f"Using the scan from {age} (--rescan to redo it).", file=sys.stderr)
        return json.loads(cached.read_text())
    node = shutil.which("node")
    if not node:
        raise Fail("node isn't installed (needed to read the replays)")
    CACHE.mkdir(exist_ok=True)
    partial = cached.with_suffix(".tmp")
    print("Scanning the replays for matching highlights; the result is kept in cache/.", file=sys.stderr)
    done = subprocess.run([node, str(FINDER), str(data), *extra, "--top", "0", "-o", str(partial)],
                          cwd=HERE, stdout=subprocess.DEVNULL)
    if done.returncode:
        raise Fail(f"find_highlights.mjs failed (exit code {done.returncode})")
    os.replace(partial, cached)
    return json.loads(cached.read_text())


def describe(clip):
    who = f"{clip['attacker']['character']} -> {clip['victim']['character']}"
    kinds = clip.get("types") or ["combo"]
    if clip.get("detail"):  # rare-kill and the movement tech say what they are themselves
        return f"{' + '.join(kinds)}: {who}, {clip['detail']}, {clip['seconds']:g} s, {clip['stage']}"
    ko = f", KO at {clip['killPercent']:g}%" if clip.get("didKill") and "killPercent" in clip else " (KO)" if clip["didKill"] else ""
    behind = f", from {clip['stocksBehind']} stocks behind" if "comeback" in kinds else ""
    line = (f"{' + '.join(kinds)}: {who}, {clip['moves']} moves, {clip['damage']:g}%{ko}{behind}, "
            f"{clip['seconds']:g} s, {clip['stage']}")
    for tech in clip.get("tech") or []:
        line += f"\n  {tech['kind']} at frame {tech['frame']}: {tech['detail']}"
    if clip.get("sequence"):
        line += f"\n  moves: {', '.join(clip['moveList'])}; {clip['sequence']} at frames " + \
            ", ".join(str(f) for f in clip["sequenceFrames"])
    return line


# ---------------------------------------------------------------- slp2video
def load_slp2video(root: Path):
    folder = root / "tools" / "slp2video"
    if not (folder / "slp2video.py").is_file():
        raise Fail(f"no tools/slp2video/slp2video.py in {root}: pass --alphasolve DIR or set ALPHASOLVE_DIR")
    sys.path.insert(0, str(folder))
    import slp2video
    return slp2video


def absolute_child_paths(argv):
    out = list(argv)
    for i, token in enumerate(out):
        for flag in CHILD_PATH_FLAGS:
            value = out[i + 1] if token == flag and i + 1 < len(out) else None
            if token.startswith(flag + "="):
                value = token[len(flag) + 1:]
            if value is None or not Path(value).expanduser().exists():
                continue
            resolved = str(Path(value).expanduser().resolve())
            if token == flag:
                out[i + 1] = resolved
            else:
                out[i] = f"{flag}={resolved}"
    return out


class Video:
    """slp2video's view of the options: checked once, before anything is scanned."""

    def __init__(self, sv, argv, passthrough):
        self.sv, self.argv, self.passthrough = sv, argv, passthrough
        try:
            self.args, _ = sv.parse(["replay.slp", *argv])
        except SystemExit as stop:
            if stop.code:
                raise Fail("slp2video can't take those options (make_clip.py passes on every option it doesn't "
                           "know itself; see --help)") from None
            raise
        if self.args.start_frame is not None or self.args.end_frame is not None:
            raise Fail("--start-frame and --end-frame come from the combo; leave them out")
        self.reference = self.plan(YOSHIS_STORY if self.args.shy_guy_sprite else BATTLEFIELD)
        if isinstance(self.reference, Exception):
            raise Fail(str(self.reference))
        self._fits = {}

    def plan(self, stage_id):
        try:
            return self.sv.make_plan(self.args, stage_id)
        except self.sv.UsageError as error:
            return error

    def fits(self, stage_id) -> bool:
        """Whether slp2video renders a combo on this stage the way it was asked to (stage drawn, sprite...)."""
        if stage_id not in self._fits:
            plan = self.plan(stage_id) if stage_id is not None else None
            self._fits[stage_id] = (plan is not None and not isinstance(plan, Exception)
                                    and plan.mode == self.reference.mode
                                    and (plan.sprite is None) == (self.reference.sprite is None))
        return self._fits[stage_id]

    def check_tools(self):
        """What slp2video would only find missing after the render (Blender, the model, the CRT), and the rest."""
        locate, args = self.sv.locate, self.args
        try:
            locate.find_dolphin(args.dolphin)
            locate.find_ffmpeg(args.ffmpeg)
            if args.animelee:
                locate.find_animelee_iso()
            else:
                locate.check_iso(locate.find_iso(args.iso))
            self.sv.preflight(args, self.reference)
        except (self.sv.UsageError, locate.NotFound, RuntimeError, KeyError, ValueError) as error:
            raise Fail(str(error)) from None

    def what(self) -> str:
        r = self.reference
        drawn = {"stage": "the stage without its background", "characters": "the fighters",
                 "game": "the whole game, background and all"}[r.mode]
        if r.model:
            drawn += ", on " + ("the logo stage" if r.model == "logo" else Path(r.model).name)
        extras = [label for on, label in ((self.args.animelee, "Animelee"), (r.static_camera, "static camera"),
                                          (r.crt, "CRT")) if on]
        look = "transparent" if r.transparent else f"on #{r.background}" if r.background else "opaque"
        return f"{drawn} ({', '.join(extras + [look, r.fmt])})"

    def why_none(self, stage_ids) -> str:
        r = self.reference
        if r.sprite:
            return "none are on Yoshi's Story, the only stage with Shy Guys"
        if r.mode == "stage":
            return ("none are on Battlefield or Dream Land, the stages whose background can be removed with the "
                    "stage drawn; add --characters-only, or --keep-background")
        if r.model:
            return "none are on the six legal stages, the only ones a model can be fitted to"
        return "none are on a stage slp2video can render this way"

    def command(self, clip, folder: Path):
        cmd = [sys.executable, str(Path(self.sv.__file__).resolve()), clip["file"],
               "--start-frame", str(clip["clipStart"]), "--end-frame", str(clip["clipEnd"])]
        if not self.args.output:
            cmd += ["--out-dir", str(folder)]
        cmd += self.argv
        return cmd + (["--", *self.passthrough] if self.passthrough else [])


def run_slp2video(cmd):
    """Run slp2video, showing all it prints, and return the files it says it wrote."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
                            env={**os.environ, "PYTHONUNBUFFERED": "1"})
    lines = []
    for line in proc.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
        lines.append(line.rstrip("\n"))
    code = proc.wait()
    done = max((i for i, line in enumerate(lines) if line.startswith("done in ")), default=None)
    outputs = []
    for line in lines[done + 1:] if done is not None else []:
        if not line.startswith("  "):
            break
        path = Path(re.split(r"  \(", line.strip(), maxsplit=1)[0])
        if path.is_file():
            outputs.append(path.resolve())
    return code, outputs


def new_folder(parent: Path, clip) -> Path:
    base = f"{Path(clip['file']).stem} frames {clip['clipStart']} to {clip['clipEnd']}"
    folder, n = parent / base, 2
    while folder.exists():
        folder, n = parent / f"{base} ({n})", n + 1
    return folder


# ---------------------------------------------------------------- the command
def run(args, forwarded, passthrough):
    check_kinds(args.type)
    check_sequence(args.sequence)
    check_with(args.with_tech, args.type)
    root = Path(args.alphasolve or os.environ.get("ALPHASOLVE_DIR") or DEFAULT_ALPHASOLVE).expanduser().resolve()
    video_argv = absolute_child_paths((["--characters-only"] if args.hide_stage else []) + forwarded)
    video = Video(load_slp2video(root), video_argv, passthrough)
    video.check_tools()
    data = Path(args.data).expanduser().resolve()
    if not data.is_dir():
        raise Fail(f"{data} is not a folder of replays")

    combos = find_combos(data, finder_args(args), args.rescan)
    fitting = [c for c in combos if video.fits(c.get("stageId"))]
    if not fitting:
        if combos:
            raise Fail(f"{len(combos)} highlights fit the requirements, but {video.why_none({c.get('stageId') for c in combos})}")
        raise Fail("nothing fits those requirements; loosen them (a lower --min-moves or --min-damage, say)")

    clip = random.Random(args.seed).choice(fitting)
    left_out = len(combos) - len(fitting)
    note = f" ({left_out} more are on stages that can't be rendered this way)" if left_out else ""
    print(f"{len(fitting)} highlights fit{note}. Picked {describe(clip)}", file=sys.stderr)
    print(f"  {Path(clip['file']).name}: frames {clip['startFrame']} to {clip['endFrame']}, "
          f"clip {clip['clipStart']} to {clip['clipEnd']}", file=sys.stderr)
    print(f"  as {video.what()}", file=sys.stderr)

    folder = new_folder(Path(args.out_dir).expanduser().resolve(), clip)
    cmd = video.command(clip, folder)
    if args.dry_run:
        plan = video.plan(clip["stageId"])
        for note in plan.notes:
            print(f"  note: {note}", file=sys.stderr)
        print("Would run:\n  " + shlex.join(cmd))
        return 0

    if not video.args.output:
        folder.mkdir(parents=True)
    started = time.monotonic()
    code, outputs = run_slp2video(cmd)
    if not video.args.output and not outputs:
        outputs = sorted(p for p in folder.iterdir() if p.is_file())
    if code or not outputs:
        if folder.exists() and not any(folder.iterdir()):
            folder.rmdir()
        raise Fail(f"slp2video failed (exit code {code})")

    record = folder / "clip.json" if not video.args.output else outputs[0].with_name(f"{outputs[0].stem} clip.json")
    record.write_text(json.dumps({"clip": clip, "outputs": [str(p) for p in outputs], "command": cmd,
                                  "combosThatFit": len(fitting), "seed": args.seed}, indent=2) + "\n")
    print(f"\nFinished in {time.monotonic() - started:.0f} s: {describe(clip)}", file=sys.stderr)
    for path in outputs:
        print(f"  {path}", file=sys.stderr)
    print(f"  {record}", file=sys.stderr)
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
    except Fail as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\nstopped", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
