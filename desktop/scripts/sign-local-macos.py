"""Keep the same code requirement across local Clipy builds, without changing trust or TCC."""
import argparse
import ctypes
import fcntl
import os
import plistlib
import re
import secrets
import subprocess
import tempfile
from pathlib import Path

BUNDLE = "online.clipy.local"
SERVICE = BUNDLE + ".build-signing"
ACCOUNT = "clipy-local"
NAME = "Clipy Local Private Build"
ROOT = Path.home() / "Library/Application Support/ClipyLocalBuild"
IDENTITY = ROOT / "identity.p12"
ENTITLEMENTS = Path(__file__).resolve().parents[1] / "src-tauri/entitlements.plist"
SECURITY = "/usr/bin/security"
OPENSSL = "/usr/bin/openssl"
CODESIGN = "/usr/bin/codesign"
INSTALLED = Path("/Applications/Clipy Local.app")


def run(*args, stdin=None, check=True):
    result = subprocess.run(args, text=True, capture_output=True, input=stdin)
    if check and result.returncode:
        # security's interactive diagnostics can contain the input, including secrets.
        reason = result.stderr.strip() if args[0] == CODESIGN else str(result.returncode)
        raise SystemExit(f"{args[0]} {args[1]} failed: {reason}")
    return result


def security(*args):
    if any(re.search(r'["\\\r\n]', str(x)) for x in args):
        raise SystemExit("Invalid keychain argument")
    command = " ".join(f'"{x}"' for x in args)
    run(SECURITY, "-i", stdin=command + "\n")


def identity(tmp, initialize):
    params = ["-s", SERVICE, "-a", ACCOUNT]
    saved = run(SECURITY, "find-generic-password", *params, "-w", check=False)
    if IDENTITY.is_file() and not saved.returncode:
        password = saved.stdout.strip()
        if re.fullmatch("[a-f0-9]{64}", password):
            return password
    if IDENTITY.exists() or saved.returncode != 44:
        raise SystemExit("本地签名文件和钥匙串不匹配或已锁定，请恢复原身份。不会覆盖或重新生成。")
    if not initialize:
        raise SystemExit("请先运行 /usr/bin/python3 scripts/sign-local-macos.py --init 初始化本机签名。")
    password = secrets.token_hex(32)
    config = tmp / "codesign.cnf"
    config.write_text(f"""[req]
distinguished_name=dn
prompt=no
x509_extensions=cs
[dn]
CN={NAME}
[cs]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
subjectKeyIdentifier=hash
""")
    run(OPENSSL, "req", "-x509", "-newkey", "rsa:3072", "-days", "3650", "-config", config,
        "-keyout", tmp / "key", "-out", tmp / "cert", "-passout", "stdin", stdin=password + "\n")
    run(OPENSSL, "pkcs12", "-export", "-inkey", tmp / "key", "-in", tmp / "cert",
        "-out", tmp / "identity.p12", "-passin", "stdin", "-passout", "stdin",
        stdin=(password + "\n") * 2)
    (tmp / "identity.p12").replace(IDENTITY)
    security("add-generic-password", *params, "-T", SECURITY, "-w", password)
    return identity(tmp, False)


def check_bundle(app):
    if app.is_symlink() or not app.is_dir():
        raise SystemExit("目标必须是 Clipy Local 应用目录。")
    with (app / "Contents/Info.plist").open("rb") as file:
        info = plistlib.load(file)
    if info.get("CFBundleIdentifier") != BUNDLE or info.get("CFBundleExecutable") != "clipy-desktop":
        raise SystemExit("仅支持 Clipy Local。")


def designated(app):
    check_bundle(app)
    run(CODESIGN, "--verify", "--deep", "--strict", app)
    signature = run(CODESIGN, "-d", "-r-", app)
    lines = (signature.stdout + "\n" + signature.stderr).splitlines()
    requirements = [s[len("designated => "):] for s in lines if s.startswith("designated => ")]
    pattern = rf'identifier "{re.escape(BUNDLE)}" and certificate leaf = H"[0-9A-Fa-f]{{40}}"'
    if len(requirements) != 1 or not re.fullmatch(pattern, requirements[0]):
        raise SystemExit("无法确认 Clipy Local 的固定签名身份。已保留现有安装。")
    return requirements[0]


def check_upgrade(build):
    new = designated(build)
    if INSTALLED.exists() or INSTALLED.is_symlink():
        old = designated(INSTALLED)
        if old != new:
            raise SystemExit("本机签名要求发生变化，已保留当前安装及其授权。请用原签名身份重新构建。")
        run(CODESIGN, "--verify", "--strict", "-R=" + old, build)
    return new


def exchange(a, b):
    swap = ctypes.CDLL(None, use_errno=True).renamex_np
    swap.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    swap.restype = ctypes.c_int
    if swap(os.fsencode(a), os.fsencode(b), 2):  # RENAME_SWAP
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def install(build):
    identity = check_upgrade(build)
    with tempfile.TemporaryDirectory(dir=INSTALLED.parent) as tmp:
        stage = Path(tmp) / INSTALLED.name
        run("/usr/bin/ditto", build, stage)
        if check_upgrade(stage) != identity:
            raise SystemExit("暂存副本身份不一致。")
        exe = str(INSTALLED / "Contents/MacOS/clipy-desktop")
        if exe in (line.strip() for line in run("/bin/ps", "-A", "-o", "comm=").stdout.splitlines()):
            raise SystemExit("请先保存录制并退出 Clipy Local，然后重新安装。")
        if INSTALLED.exists():
            exchange(stage, INSTALLED)
            try:
                if designated(INSTALLED) != identity:
                    raise SystemExit("安装后身份校验失败。")
            except BaseException:
                exchange(stage, INSTALLED)
                raise
        else:
            stage.rename(INSTALLED)
    print(f"已安装 {INSTALLED}")


def sign(app, tmp, password):
    check_bundle(app)
    keychain = tmp / "signing.keychain-db"
    try:
        security("create-keychain", "-p", password, keychain)
        security("import", IDENTITY, "-k", keychain, "-P", password, "-x", "-T", CODESIGN)
        # Apply only to the transient keychain containing our single signing key.
        security("set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain)
        identities = run(SECURITY, "find-identity", "-p", "codesigning", keychain).stdout
        match = re.search(r'([0-9A-F]{40}) "' + NAME + '"', identities)
        if not match:
            raise SystemExit("无法读取本机签名身份。")
        fingerprint = match.group(1)
        requirement = f'identifier "{BUNDLE}" and certificate leaf = H"{fingerprint}"'
        run(CODESIGN, "--force", "--sign", fingerprint, "--keychain", keychain,
            "--timestamp=none", "--entitlements", ENTITLEMENTS,
            "-r", "=designated => " + requirement, app)
        run(CODESIGN, "--verify", "--deep", "--strict", app)
        run(CODESIGN, "--verify", "--strict", "-R=" + requirement, app)
        check_upgrade(app)
        print(f"Clipy Local 签名验证通过 · {fingerprint}")
    finally:
        if keychain.exists():
            run(SECURITY, "delete-keychain", keychain)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--init", action="store_true", help="Create the local identity only on first setup.")
    parser.add_argument("--install", action="store_true", help="Install a signed build without changing its identity.")
    parser.add_argument("app", nargs="?", type=Path)
    args = parser.parse_args()
    if not args.app and not args.init:
        parser.error("missing .app path")
    os.umask(0o077)
    if args.app and args.app.resolve() == INSTALLED.resolve():
        parser.error("请指定构建产物，不能直接修改已安装的应用。")
    if args.install and (not args.app or args.init):
        parser.error("--install requires a signed .app and cannot be used with --init")
    ROOT.mkdir(mode=0o700, exist_ok=True)
    with (ROOT / ".lock").open("a") as lock, tempfile.TemporaryDirectory(dir=ROOT) as folder:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.install:
            install(args.app)
            raise SystemExit(0)
        work = Path(folder)
        secret = identity(work, args.init)
        if args.app:
            sign(args.app, work, secret)
