#!/bin/sh
# Build the IPK, install it on the TV, check the installed files match the
# build, and reload the app so it runs them.
# Refuses while the app is playing something, unless --force is given:
# reloading cuts off whatever is being watched.
set -e
cd "$(dirname "$0")/.."

TV=${TV:-c2tv}
APP=io.github.clacksy.silotv
ROOT=/media/developer/apps
PORT=9998

title=$(ssh "$TV" "curl -s http://127.0.0.1:$PORT/json" | grep -o '"title": *"[^"]*"' | head -1 || true)
case "$title" in
  *player*)
    if [ "$1" != "--force" ]; then
      echo "The TV is playing something ($title). Not installing; rerun with --force to interrupt it."
      exit 1
    fi
    ;;
esac

# build.py writes the payload's hashes; those are the files to check on the TV.
python3 build.py >/dev/null
files=$(awk '{print $2}' silo-webos.sha256 | tr '\n' ' ')
want=$(awk '{print $1}' silo-webos.sha256)
ssh "$TV" 'cat > /tmp/silo-webos.ipk' < silo-webos.ipk

# luna-send gives up as soon as its stdin closes, so feed it a sleep. The
# install finishes after this returns; the hash check below is what proves it.
ssh "$TV" "sleep 5 | luna-send -n 1 luna://com.webos.appInstallService/dev/install \
  '{\"id\":\"$APP\",\"ipkUrl\":\"/tmp/silo-webos.ipk\",\"subscribe\":true}'" >/dev/null

tries=0
until [ "$(ssh "$TV" "cd $ROOT && sha256sum $files 2>/dev/null" | awk '{print $1}')" = "$want" ]; do
  tries=$((tries + 1))
  if [ $tries -ge 15 ]; then
    echo "Install did not take: the files on the TV don't match this build." >&2
    exit 1
  fi
  sleep 2
done
echo "installed: $(echo "$files" | wc -w | tr -d ' ') files on the TV match this build"

# A running service keeps its old code; stop it so the next call starts the
# new one. (Reinstalling also drops its root elevation; the app redoes that.)
ssh "$TV" "pkill -f '[s]ervices/$APP.service'" || true

# closeByAppId leaves the app running, so a close-and-launch keeps serving the
# old files. Reload the page in place instead; launch it only if it isn't up.
if ssh "$TV" "curl -s http://127.0.0.1:$PORT/json" | grep -q "\"$APP\""; then
  pkill -f "$PORT:127.0.0.1:$PORT" 2>/dev/null || true
  ssh -f -N -o ExitOnForwardFailure=yes -L "$PORT:127.0.0.1:$PORT" "$TV"
  python3 tools/reload.py
  echo "reloaded"
else
  ssh "$TV" "sleep 4 | luna-send -n 1 luna://com.webos.applicationManager/launch '{\"id\":\"$APP\"}'" >/dev/null
  echo "launched"
fi
