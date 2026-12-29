"""Build the self-contained API update for installed XAIX panels."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BASE = "75bf72191ea5b6c3d6530c287e643df2edf2eca3"
ANCHORS = {"server/src/lib/playback-viewers.ts", "server/src/lib/playback-service.ts"}
FEATURE = "server/src/lib/playback-assets.ts"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-o", "--output", type=Path, required=True)
    parser.add_argument("files", nargs="+", help="Changed server/src/lib/*.ts files")
    args = parser.parse_args()
    if args.output.suffix != ".zip" or args.output.is_symlink():
        parser.error("Use a .zip output file")
    selected = {name.replace("\\", "/") for name in args.files}
    if FEATURE not in selected:
        parser.error(f"Missing {FEATURE}")
    tracked = set(git("ls-tree", "-r", "--name-only", BASE, "--", "server/src/lib").decode().splitlines())
    files = {}
    payload = {}
    for name in sorted(selected | ANCHORS):
        if not re.fullmatch(r"server/src/lib/[a-zA-Z0-9_-]+\.ts", name):
            parser.error(f"Invalid source path {name}")
        source = ROOT / name
        if source.resolve(strict=True) != source or source.is_symlink():
            parser.error(f"Invalid source path {name}")
        before = digest(git("cat-file", "blob", f"{BASE}:{name}")) if name in tracked else None
        data = source.read_bytes()
        after = digest(data)
        target = "api/" + name[len("server/"):]
        files[target] = dict(before=before, after=after)
        if before != after:
            if name not in selected:
                parser.error(f"Changed file missing from arguments: {name}")
            payload[target] = data
    if "api/src/lib/playback-viewers.ts" not in payload:
        parser.error("The updated playback viewer is required")
    payload["manifest.json"] = json.dumps(dict(base=BASE, files=files), indent=2).encode()
    for filename in ("__main__.py", "README.md"):
        payload[filename] = (HERE / filename).read_bytes()
    # Fixed member times and order make repeated builds deterministic.
    with ZipFile(args.output, "w") as archive:
        for name, data in sorted(payload.items()):
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    print(f"{digest(args.output.read_bytes())}  {args.output}")


if __name__ == "__main__":
    main()
