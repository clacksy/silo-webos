#!/usr/bin/env python3
"""Build silo-webos.ipk (a webOS installable package).

An IPK is an `ar` archive containing, in order:
    debian-binary   the text "2.0\n"
    control.tar.gz  package metadata
    data.tar.gz     the payload (usr/palm/applications/<id>/...)
"""
import io
import json
import os
import tarfile
import time

import argparse
import hashlib
import re
import sys

APP_ID = "io.github.clacksy.silotv"
SERVICE_ID = APP_ID + ".service"
ROOT = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(ROOT, "appinfo.json")) as fh:
    VERSION = json.load(fh)["version"]
OUT = os.path.join(ROOT, "silo-webos.ipk")
# "sha256  path" for every payload file, relative to the TV's
# /media/developer/apps: tools/deploy.sh checks the install against it.
MANIFEST = os.path.join(ROOT, "silo-webos.sha256")

SKIP_NAMES = {".DS_Store", "build.py", "make-icons.py", "silo-webos.ipk", "README.md", "HANDOFF.md", "seed.example.js"}
SKIP_DIRS = {"__pycache__", ".git", "tools"}


def tar_gz(members):
    buf = io.BytesIO()
    now = int(time.time())
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.GNU_FORMAT) as tf:
        for arcname, data, mode in members:
            info = tarfile.TarInfo(arcname)
            info.size = len(data)
            info.mode = mode
            info.mtime = now
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def ar_archive(members):
    out = io.BytesIO()
    out.write(b"!<arch>\n")
    now = int(time.time())
    for name, data in members:
        header = "{:<16}{:<12}{:<6}{:<6}{:<8}{:<10}`\n".format(
            name, now, 0, 0, "100644", len(data)
        ).encode("ascii")
        assert len(header) == 60, "ar header must be 60 bytes"
        out.write(header)
        out.write(data)
        if len(data) % 2:
            out.write(b"\n")
    return out.getvalue()


INCLUDE_FILES = ("appinfo.json", "index.html")
INCLUDE_DIRS = ("css", "js", "icons")


def collect_payload():
    """Only app files belong in the package.

    Without this allowlist, docs, screenshots, the licence and the store
    listing would all be shipped inside the IPK.
    """
    members = []
    paths = [os.path.join(ROOT, name) for name in INCLUDE_FILES]
    for d in INCLUDE_DIRS:
        for dirpath, _dirnames, filenames in os.walk(os.path.join(ROOT, d)):
            for name in sorted(filenames):
                paths.append(os.path.join(dirpath, name))

    for full in sorted(paths):
        if not os.path.isfile(full) or os.path.basename(full) in SKIP_NAMES:
            continue
        rel = os.path.relpath(full, ROOT).replace(os.sep, "/")
        with open(full, "rb") as fh:
            data = fh.read()
        mode = 0o644
        members.append(("usr/palm/applications/%s/%s" % (APP_ID, rel), data, mode))

    # The phone-remote receiver, a JS service the installer registers from
    # the package's packageinfo.json.
    service_dir = os.path.join(ROOT, "service")
    for name in sorted(os.listdir(service_dir)):
        full = os.path.join(service_dir, name)
        if os.path.isfile(full) and name not in SKIP_NAMES:
            with open(full, "rb") as fh:
                members.append(("usr/palm/services/%s/%s" % (SERVICE_ID, name), fh.read(), 0o644))
    packageinfo = {"id": APP_ID, "version": VERSION, "app": APP_ID, "services": [SERVICE_ID]}
    members.append(("usr/palm/packages/%s/packageinfo.json" % APP_ID,
                    (json.dumps(packageinfo, indent=2) + "\n").encode("utf-8"), 0o644))
    return members


CONTROL = """Package: {app_id}
Version: {version}
Architecture: all
Maintainer: silo-webos
Section: misc
Priority: optional
Description: Silo client for LG webOS TVs
 An unofficial Silo client for rooted LG webOS televisions. Connects to a
 Silo server's Jellyfin-compatible API: Quick Connect or password sign-in,
 library browsing, detail views and playback with resume tracking.
""".format(app_id=APP_ID, version=VERSION)


def check_release_safe():
    """Refuse to build a distributable package containing a session token.

    Reads js/seed.js as code, with comments stripped, so the placeholder
    examples written in the template's documentation do not trip the check.
    """
    seed = os.path.join(ROOT, "js", "seed.js")
    problems = []
    if os.path.exists(seed):
        raw = open(seed, encoding="utf-8").read()
        code = re.sub(r"/\*.*?\*/", "", raw, flags=re.S)
        code = re.sub(r"(?m)^\s*//.*$", "", code)

        token = re.search(r"""token\s*:\s*['\"]([^'\"]*)['\"]""", code)
        if token and token.group(1).strip():
            problems.append("js/seed.js contains an access token")

        for pattern, label in (
            (r"""SILO_DEFAULT_SERVER\s*=\s*['\"]([^'\"]*)['\"]""", "defaults to a real server"),
            (r"""server\s*:\s*['\"]([^'\"]*)['\"]""", "seeds a session against a real server"),
        ):
            found = re.search(pattern, code)
            if found and found.group(1).strip() and "example." not in found.group(1):
                problems.append("js/seed.js " + label + ": " + found.group(1))

    if problems:
        print("REFUSING to build a release package:", file=sys.stderr)
        for item in problems:
            print("  - " + item, file=sys.stderr)
        print("\nBuild a neutral js/seed.js from js/seed.example.js first.", file=sys.stderr)
        sys.exit(1)
    print("release check: no session token in the payload")


def main():
    parser = argparse.ArgumentParser(description="Build silo-webos.ipk")
    parser.add_argument("--release", action="store_true",
                        help="verify the package is safe to distribute (no token)")
    args = parser.parse_args()
    if args.release:
        check_release_safe()

    payload = collect_payload()
    data_tar = tar_gz(payload)
    control_tar = tar_gz([("control", CONTROL.encode("utf-8"), 0o644)])
    debian_binary = b"2.0\n"

    ipk = ar_archive([
        ("debian-binary", debian_binary),
        ("control.tar.gz", control_tar),
        ("data.tar.gz", data_tar),
    ])

    with open(OUT, "wb") as fh:
        fh.write(ipk)
    with open(MANIFEST, "w") as fh:
        for arcname, data, _ in payload:
            fh.write("%s  %s\n" % (hashlib.sha256(data).hexdigest(), arcname))

    digest = hashlib.sha256(ipk).hexdigest()
    print("built %s" % OUT)
    print("  sha256: %s" % digest)
    print("  payload files: %d" % len(payload))
    print("  size: %.1f KB" % (len(ipk) / 1024.0))
    for arcname, data, _ in payload:
        print("    %-72s %6d B" % (arcname, len(data)))


if __name__ == "__main__":
    main()
