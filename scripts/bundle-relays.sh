#!/usr/bin/env bash
# Build-time only. Pin the bytes before allowing them into a signed SorTUN release.
set -euo pipefail

arch=${1:?architecture}
out=${2:?destination}
mkdir -p "$out/notices"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
case "$arch" in
  x86_64)
    goarch=amd64; zigarch=x86_64-linux-musl
    v2=1b6d47e6b850479b23fda484b3a8193c7bc0d5dc38fa5a02b4b4c57a77534d92
    v3=f4c1255dc892a7014c0ad6e5f1c3573108f7bea4403f04f21873406ab58aa666 ;;
  aarch64)
    goarch=arm64; zigarch=aarch64-linux-musl
    v2=3c1bf20c223f424f9a706cc4a3042f6e79084ebe3becca4899e1dc9fb86fd661
    v3=4c704c92df6eeea8a3b08d0de4fd3c44343095a20136b3b6cf334f98d2f174ab ;;
  armv7)
    goarch=armv7; zigarch=arm-linux-musleabihf
    # Zig's generic ARM CPU need not be ARMv7, so pin the ARMv7-A baseline.
    v2=7364701a884b67ffffdba28ab07dc438f5b063b4b379797ae799b01d566ad0df
    v3=721343061accae0003c380eec61188dda75f5d324ce9ffdd733c4251cb9d2210 ;;
  *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
esac
download() {
  local url=$1 digest=$2 dest=$3
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
    --retry 3 --connect-timeout 15 --max-time 180 "$url" -o "$dest"
  printf '%s  %s\n' "$digest" "$dest" | sha256sum --check --strict
}
gost() {
  local repo=$1 version=$2 digest=$3 name=$4 archive
  archive=gost_${version}_linux_${goarch}.tar.gz
  download "https://github.com/$repo/releases/download/v$version/$archive" "$digest" "$archive"
  tar -xOzf "$archive" gost > "$out/$name"
  tar -xOzf "$archive" LICENSE > "$out/notices/$name.LICENSE"
  chmod 0755 "$out/$name"
}
gost ginuerzh/gost 2.12.0 "$v2" gost-v2
gost go-gost/gost 3.3.3 "$v3" gost-v3
ha=haproxy-3.0.32.tar.gz
download "https://www.haproxy.org/download/3.0/src/$ha" \
  e9e93866280b8c8ef115eefe519ea17b1d7a2d893cc80c159251009dba5fd2a1 "$ha"
tar -xzf "$ha"
cc="zig cc -target $zigarch -mcpu=baseline"
if [[ $arch == armv7 ]]; then cc="zig cc -target $zigarch -mcpu=generic+v7a-neon"; fi
# This is a private TCP forwarder, not an installed HAProxy system daemon.
make -C "${ha%.tar.gz}" -j "${SORTUN_RELAY_JOBS:-2}" TARGET=linux-musl \
  CC="$cc" ARCH_FLAGS= STD_CFLAGS=-fwrapv LDFLAGS="-static -s" USE_THREAD= USE_QUIC= USE_OPENSSL=
install -m 0755 "${ha%.tar.gz}/haproxy" "$out/haproxy"
install -m 0644 "${ha%.tar.gz}/LICENSE" "$out/notices/haproxy.LICENSE"
install -m 0644 "$ha" "$out/notices/$ha"
for bin in gost-v2 gost-v3 haproxy; do
  test -s "$out/$bin"
  headers=$(readelf -l "$out/$bin")
  if [[ $headers == *INTERP* ]]; then
    echo "$bin depends on a host dynamic loader" >&2
    exit 1
  fi
done
