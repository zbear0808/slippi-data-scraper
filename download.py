# /// script
# requires-python = ">=3.9"
# dependencies = ["huggingface_hub"]
# ///
from pathlib import Path

from huggingface_hub import snapshot_download

REPO = "erickfm/slippi-public-dataset-v3.7"
# None of these characters are split into batches in the dataset
# (each has fewer than 9,000 files), so the whole folder is the "batch".
CHARACTERS = ["KIRBY", "JIGGLYPUFF", "PICHU", "PIKACHU", "YOSHI"]

out = Path(__file__).parent / "data"

snapshot_download(
    REPO,
    repo_type="dataset",
    local_dir=out,
    allow_patterns=[f"{c}/*" for c in CHARACTERS],
)

for c in CHARACTERS:
    print(c, len(list((out / c).rglob("*.slp"))), "files")
