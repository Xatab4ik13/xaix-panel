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
BASES = {
    "screenshots": "75bf72191ea5b6c3d6530c287e643df2edf2eca3",
    "public-assets": "2ab9f1dba8b9fe3196171dacd6e84beb32d33a64",
    "guest-gate-v2": "8b964cf2bf1ee094d53e748b1491b74d66d6c05d",
}
FEATURE = "server/src/lib/playback-assets.ts"
PUBLIC_IP = "server/src/lib/playback-public-ip.ts"
VIEWERS = "server/src/lib/playback-viewers.ts"
ANCHORS = {VIEWERS, "server/src/lib/playback-service.ts"}
COOKIES = "server/src/lib/playback-cookies.ts"
COOKIE_MODULES = ANCHORS | {COOKIES, "server/src/lib/playback-screenshots.ts"}
GATE_MARKER = b"xaix-guest-gate-v2"
COOKIE_MARKER = b"xaix-cookie-consent-v1"
COOKIE_IMPORT = b"./playback-cookies.js"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def api_path(name):
    return "api/" + name[len("server/"):]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", choices=BASES, default="screenshots",
                        help="Version already installed on the server (default: screenshots)")
    parser.add_argument("-o", "--output", type=Path, required=True)
    parser.add_argument("files", nargs="+", help="Changed server/src/lib/*.ts files")
    args = parser.parse_args()
    if args.output.suffix != ".zip" or args.output.is_symlink():
        parser.error("Use a .zip output file")
    selected = {name.replace("\\", "/") for name in args.files}
    base = BASES[args.base]
    hotfix = args.base == "public-assets"
    cookies = args.base == "guest-gate-v2"
    required = COOKIE_MODULES if cookies else {FEATURE}
    if required - selected:
        parser.error("Missing " + ", ".join(sorted(required - selected)))
    tracked = set(git("ls-tree", "-r", "--name-only", base, "--", "server/src/lib").decode().splitlines())
    files = {}
    changed = {}
    for name in sorted(selected | ANCHORS | {FEATURE, PUBLIC_IP}):
        if not re.fullmatch(r"server/src/lib/[a-zA-Z0-9_-]+\.ts", name):
            parser.error(f"Invalid source path {name}")
        source = ROOT / name
        if source.resolve(strict=True) != source or source.is_symlink():
            parser.error(f"Invalid source path {name}")
        before = digest(git("cat-file", "blob", f"{base}:{name}")) if name in tracked else None
        data = source.read_bytes()
        after = digest(data)
        files[api_path(name)] = dict(before=before, after=after)
        if before != after:
            if name not in selected:
                parser.error(f"Changed file missing from arguments: {name}")
            changed[name] = data
    if hotfix and GATE_MARKER not in changed.get(FEATURE, b""):
        parser.error("The updated playback-assets.ts must contain the xaix-guest-gate-v2 marker")
    if not hotfix and VIEWERS not in changed:
        parser.error("The updated playback viewer is required")
    viewer = changed.get(VIEWERS, b"")
    if cookies or COOKIES in selected or COOKIE_IMPORT in viewer:
        missing = COOKIE_MODULES - changed.keys()
        if missing:
            parser.error("Missing cookie update changes in " + ", ".join(sorted(missing)))
        if COOKIE_MARKER not in changed[COOKIES]:
            parser.error("The cookie consent module and its xaix-cookie-consent-v1 marker are required")
        if COOKIE_IMPORT not in viewer:
            parser.error("The updated playback viewer must import playback-cookies.js")
    if cookies and {FEATURE, PUBLIC_IP} & changed.keys():
        parser.error("The cookie update requires unchanged playback-assets.ts and playback-public-ip.ts")
    payload = {api_path(name): data for name, data in changed.items()}
    payload["manifest.json"] = json.dumps(dict(base=base, files=files), indent=2).encode()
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
