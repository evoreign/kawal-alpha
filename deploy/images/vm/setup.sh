#!/bin/sh
# Prepares a Railway Sandbox VM as Kawal's analyze machine (ADR-013), once per Kawal version and
# advisory snapshot; kawal-server then saves the VM's disk as a checkpoint and boots one fresh VM
# per scan from it. The same tools and layout as the analyze image (deploy/images/analyze), so
# `kawal scan --disposable-vm` finds them where IMAGE_GITLEAKS and IMAGE_OPENGREP say:
#
#   /opt/node            Node.js
#   /opt/kawal/app       the Kawal CLI (uploaded by kawal-server as /tmp/kawal-bundle.tgz)
#   /opt/kawal/rules     Kawal's rules, gitleaks.toml, and an empty .gitleaksignore
#   /opt/kawal/advisories  the advisory snapshot (uploaded as /tmp/kawal-advisories.tgz)
#   /usr/local/bin/gitleaks, /opt/opengrep/opengrep.bin
#
# Every download is pinned and checked against its SHA-256 before use. The VM is Ubuntu (glibc),
# so Opengrep is the manylinux build, where the Alpine analyze image uses the musl one.
set -eu

case "$(uname -m)" in
  x86_64)
    node_arch=x64; node_sum=28ea0a438de9a13bd7891fd758eee6c7819ee8af5442dfd8d45bd65e56d4228c
    gitleaks_arch=x64; gitleaks_sum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
    opengrep_arch=x86; opengrep_sum=a66aa3278457f02b287b985a45b6762aebcaba5000f2689245fd1ed86d1456c7
    ;;
  aarch64 | arm64)
    node_arch=arm64; node_sum=b7e7991d5407815adfa74a2a9cd4db683552c8ce32ff4a295c22e972849c3f5d
    gitleaks_arch=arm64; gitleaks_sum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
    opengrep_arch=aarch64; opengrep_sum=90acea5df4b733083f388d4feeb250ca802f671b33d1f222653d1e571dd2b0d8
    ;;
  *)
    echo "no pinned tools for $(uname -m)" >&2
    exit 1
    ;;
esac

fetch() {
  # fetch <url> <file> <sha256>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$2" "$1"
  else
    wget -q -O "$2" "$1"
  fi
  echo "$3  $2" | sha256sum -c - >/dev/null
}

work=$(mktemp -d)

# Node.js, the version the server image runs.
fetch "https://nodejs.org/dist/v24.22.0/node-v24.22.0-linux-${node_arch}.tar.gz" "$work/node.tgz" "$node_sum"
rm -rf /opt/node && mkdir -p /opt/node
tar -xzf "$work/node.tgz" -C /opt/node --strip-components=1 --no-same-owner

# gitleaks.
fetch "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_${gitleaks_arch}.tar.gz" \
  "$work/gitleaks.tgz" "$gitleaks_sum"
tar -xzf "$work/gitleaks.tgz" -C "$work" gitleaks
install -m 0755 "$work/gitleaks" /usr/local/bin/gitleaks

# Opengrep, unpacked once so scans run opengrep.bin directly. It unpacks under XDG_CACHE_HOME when
# the machine sets one, and under HOME/.cache only otherwise, so both are set here
# (docs/notes/2026-12-04-opengrep-unpack-folder.md).
fetch "https://github.com/opengrep/opengrep/releases/download/v1.30.2/opengrep_manylinux_${opengrep_arch}" \
  "$work/opengrep" "$opengrep_sum"
chmod 0755 "$work/opengrep"
HOME="$work/unpack" XDG_CACHE_HOME="$work/unpack/.cache" "$work/opengrep" --version >/dev/null
rm -rf /opt/opengrep
mv "$work/unpack/.cache/opengrep/v1.30.2" /opt/opengrep

# Kawal, its rules (YAML only, as in the analyze image), and the gitleaks config.
rm -rf /opt/kawal && mkdir -p /opt/kawal/app /opt/kawal/advisories
tar -xzf /tmp/kawal-bundle.tgz -C /opt/kawal/app --no-same-owner
cp -R /opt/kawal/app/rules /opt/kawal/rules
find /opt/kawal/rules -type f ! -name '*.yaml' -delete
cp /opt/kawal/app/deploy/images/analyze/gitleaks.toml /opt/kawal/gitleaks.toml
: > /opt/kawal/empty.gitleaksignore
tar -xzf /tmp/kawal-advisories.tgz -C /opt/kawal/advisories --no-same-owner
chmod -R a+rX,go-w /opt/kawal /opt/opengrep

rm -rf "$work" /tmp/kawal-bundle.tgz /tmp/kawal-advisories.tgz

# Everything a scan needs answers.
/opt/node/bin/node /opt/kawal/app/apps/cli/src/main.ts --version
/usr/local/bin/gitleaks version
/opt/opengrep/opengrep.bin --version
command -v git >/dev/null
echo "kawal-vm-ready"
