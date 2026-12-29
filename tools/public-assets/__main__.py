"""Install the XAIX guest playback update on a managed Linux deployment."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from zipfile import ZipFile


BASE = Path("/opt/haix-panel")
SCREENSHOTS = "75bf72191ea5b6c3d6530c287e643df2edf2eca3"
PUBLIC_ASSETS = "2ab9f1dba8b9fe3196171dacd6e84beb32d33a64"
GUEST_GATE_V2 = "8b964cf2bf1ee094d53e748b1491b74d66d6c05d"
VIEWERS = "api/src/lib/playback-viewers.ts"
ANCHORS = {"api/src/lib/playback-service.ts", VIEWERS}
FEATURE = "api/src/lib/playback-assets.ts"
PUBLIC_IP = "api/src/lib/playback-public-ip.ts"
COOKIES = "api/src/lib/playback-cookies.ts"
COOKIE_MODULES = ANCHORS | {COOKIES, "api/src/lib/playback-screenshots.ts"}
GATE_MARKER = "xaix-guest-gate-v2"
COOKIE_MARKER = "xaix-cookie-consent-v1"
COOKIE_IMPORT = "./playback-cookies.js"


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def current():
    link = BASE / "current"
    path = link.resolve(strict=True)
    check(link.is_symlink() and path.parent == BASE and path.name.startswith("release-")
          and path.is_dir(), "Неизвестный каталог релиза.")
    return path


def digest(data):
    return hashlib.sha256(data).hexdigest()


def prepare(archive, old):
    manifest = json.loads(archive.read("manifest.json"))
    check(manifest["base"] in (SCREENSHOTS, PUBLIC_ASSETS, GUEST_GATE_V2), "Неизвестная базовая версия.")
    hotfix = manifest["base"] == PUBLIC_ASSETS
    cookies = manifest["base"] == GUEST_GATE_V2
    files = manifest["files"]
    required = ANCHORS | {FEATURE, PUBLIC_IP}
    check(required <= set(files), "В архиве нет обязательных файлов.")
    overlay = {}
    states = set()
    for name, hashes in files.items():
        check(re.fullmatch(r"api/src/lib/[a-zA-Z0-9_-]+\.ts", name), "Неверный путь в архиве.")
        target = old / name
        check(target.resolve() == target and not target.is_symlink(), "Проверь путь " + name)
        before, after = hashes["before"], hashes["after"]
        actual = digest(target.read_bytes()) if target.exists() else None
        check(actual in (before, after), "Установленная версия отличается. Проверь " + name)
        if before == after:
            continue  # Compatibility check for an unchanged source file.
        data = archive.read(name)
        check(digest(data) == after, "Ошибка контрольной суммы " + name)
        states.add(actual == after)
        overlay[name] = data
    if cookies:
        check(FEATURE not in overlay and PUBLIC_IP not in overlay, "Изменены модули гостевого подключения.")
    elif hotfix:
        check(GATE_MARKER.encode() in overlay.get(FEATURE, b""), "Нет исправления гостевого подключения.")
    else:
        check(FEATURE in overlay and VIEWERS in overlay, "Неполное обновление плеера.")
    if cookies or COOKIES in files or COOKIE_IMPORT.encode() in overlay.get(VIEWERS, b""):
        check(COOKIE_MODULES <= overlay.keys() and COOKIE_MARKER.encode() in overlay[COOKIES]
              and COOKIE_IMPORT.encode() in overlay[VIEWERS], "Неполное обновление согласия на cookies.")
    check(len(states) == 1, "Часть файлов уже обновлена. Проверь текущий релиз.")
    return {} if True in states else overlay


def stage(old, overlay):
    release = Path(tempfile.mkdtemp(dir=BASE, prefix="release-"))
    # Keep the complete release layout so the next updater can use this tree.
    for service in ("api", "web"):
        shutil.copytree(old / service, release / service, symlinks=True)
    for name in ("compose.yaml", "nginx.conf"):
        shutil.copy2(old / name, release / name)
    (release / ".env").symlink_to(BASE / ".env")
    for name, data in overlay.items():
        target = release / name
        check(target.resolve() == target and not target.is_symlink(), "Проверь путь " + name)
        target.write_bytes(data)
        target.chmod(0o644)
    return release


def compose(release):
    return ["docker", "compose", "-p", "haixpanel", "--env-file", str(BASE / ".env"),
            "-f", str(release / "compose.yaml")]


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def run(log, *args):
    subprocess.run(args, check=True, stdout=log, stderr=subprocess.STDOUT)


def start(release, log):
    run(log, *compose(release), "up", "-d", "--wait", "--wait-timeout", "240",
        "--no-build", "--no-deps", "--force-recreate", "api")


def health(release):
    check(output(*compose(release), "port", "gateway", "80") == "127.0.0.1:18080",
          "Проверь адрес пульта.")
    curl = ["curl", "-s", "--noproxy", "*", "--max-time", "5"]
    url = "http://127.0.0.1:18080"
    for _ in range(24):
        try:
            result = json.loads(output(*curl, "-f", url + "/api/health"))
            status = curl + ["-o", "/dev/null", "-w", "%{http_code}"]
            if (result.get("ok") and output(*status, url + "/") == "200"
                    and output(*status, url + "/api/playback/state") == "401"):
                return
        except (subprocess.CalledProcessError, ValueError):
            pass
        time.sleep(2)
    raise RuntimeError("Пульт не прошёл проверку работоспособности.")


def verify(release, log):
    # Check the running image on both first install and an idempotent rerun.
    compiled = "/app/dist/src/lib/playback-assets.js"
    if GATE_MARKER.encode() in (release / FEATURE).read_bytes():
        run(log, *compose(release), "exec", "-T", "api", "grep", "-Fq", GATE_MARKER, compiled)
    else:
        run(log, *compose(release), "exec", "-T", "api", "test", "-s", compiled)
    if (release / COOKIES).is_file():
        grep = [*compose(release), "exec", "-T", "api", "grep", "-Fq"]
        run(log, *grep, COOKIE_MARKER, "/app/dist/src/lib/playback-cookies.js")
        run(log, *grep, COOKIE_IMPORT, "/app/dist/src/lib/playback-viewers.js")
    health(release)


def deploy(old, overlay):
    containers = {}
    for service in ("api", "db", "web", "gateway"):
        cid = output(*compose(old), "ps", "-q", service)
        check(cid and "\n" not in cid, "Проверь состояние сервиса " + service)
        containers[service] = cid
    image = output("docker", "inspect", "-f", "{{.Image}}", containers["api"])
    tag = output("docker", "inspect", "-f", "{{.Config.Image}}", containers["api"])
    release = stage(old, overlay)
    backup = "haix-rollback-api:" + release.name
    print("Журнал сборки", release / "update.log", flush=True)
    print("Резервный образ API", backup, flush=True)
    with (release / "update.log").open("w") as log:
        run(log, *compose(release), "config", "-q")
        run(log, "docker", "image", "tag", image, backup)
        switched = False
        try:
            print("Собираю API…", flush=True)
            run(log, *compose(release), "build", "api")
            check(current() == old, "Текущий релиз уже изменился.")
            print("Перезапускаю API и проверяю результат…", flush=True)
            switched = True
            start(release, log)
            verify(release, log)
            link = release / ".next"
            link.symlink_to(release)
            os.replace(link, BASE / "current")
        except (Exception, KeyboardInterrupt):
            print("Возвращаю предыдущую версию API…", flush=True)
            run(log, "docker", "image", "tag", backup, tag)
            if switched:
                start(old, log)
                health(old)
            print("Восстановлен прежний образ API.", flush=True)
            raise
    print("XAIX READY", release.name)
    print("Предыдущий релиз сохранён", old.name)


def main():
    check(sys.platform.startswith("linux"), "Запусти установщик на сервере XAIX.")
    check(os.geteuid() == 0 and (BASE / ".haix-managed").is_file() and (BASE / ".env").is_file(),
          "Нужен root на сервере с установленным пультом XAIX.")
    check(sys.argv[1:] in ([], ["--check"]), "Поддерживается только параметр --check.")
    import fcntl
    os.umask(0o077)
    with (BASE / "update.lock").open("a") as lock, ZipFile(sys.argv[0]) as archive:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = current()
        overlay = prepare(archive, old)
        if sys.argv[1:] == ["--check"]:
            print("Обновление совместимо с" if overlay else "Файлы уже обновлены в", old.name)
        elif overlay:
            deploy(old, overlay)
        else:
            verify(old, subprocess.DEVNULL)
            print("XAIX READY", old.name, "— обновление уже установлено.")


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as exc:
        print("Установка прервана.", exc, file=sys.stderr)
        sys.exit(1)
