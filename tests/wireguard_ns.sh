#!/usr/bin/env bash
# Isolated two-server test. This configures only ephemeral namespaces and test keys.
set -euo pipefail
BIN=$(readlink -f "${1:?path to sortun-panel}")
WORK=$(mktemp -d)
KEYS=""
A="sor-wg-a-$$"
B="sor-wg-b-$$"
cleanup() {
  ip netns del "$A" 2>/dev/null || true
  ip netns del "$B" 2>/dev/null || true
  rm -rf -- "$WORK"
  if [[ -n "$KEYS" ]]; then rm -rf -- "$KEYS"; fi
}
trap cleanup EXIT
umask 077
modprobe wireguard 2>/dev/null || true
ip netns add "$A"
ip netns add "$B"
ip link add va netns "$A" type veth peer name vb netns "$B"
for ns in "$A" "$B"; do
  ip -n "$ns" link set lo up
  ip -n "$ns" link add wg-lab type wireguard
done
ip -n "$A" addr add 192.0.2.1/24 dev va
ip -n "$A" link set va up
ip -n "$B" addr add 192.0.2.2/24 dev vb
ip -n "$B" link set vb up
echo "Configuring the isolated WireGuard peers"
# Use the conventional private config directory supported by the distro tooling.
install -d -m 0700 /etc/wireguard
KEYS=$(mktemp -d /etc/wireguard/sortun-ci.XXXXXX)
wg genkey > "$KEYS/a"
wg genkey > "$KEYS/b"
key_a=$(wg pubkey < "$KEYS/a")
key_b=$(wg pubkey < "$KEYS/b")
ip netns exec "$A" wg set wg-lab listen-port 51820 private-key "$KEYS/a" peer "$key_b" allowed-ips 10.77.70.2/32 endpoint 192.0.2.2:51820
ip netns exec "$B" wg set wg-lab listen-port 51820 private-key "$KEYS/b" peer "$key_a" allowed-ips 10.77.70.1/32 endpoint 192.0.2.1:51820
for part in a b; do
  if [[ $part == a ]]; then ns=$A; number=1; else ns=$B; number=2; fi
  ip -n "$ns" addr add "10.77.70.$number/30" dev wg-lab
  ip -n "$ns" link set wg-lab up
done
echo "Testing reachability over the WireGuard interfaces"
ip netns exec "$A" ping -c 2 -W 3 10.77.70.2 >/dev/null
echo "Testing SorTUN Bench over the existing WireGuard link"
ip netns exec "$A" python3 "$(dirname "$0")/wireguard_bench.py" "$BIN" "$B" "$WORK"
