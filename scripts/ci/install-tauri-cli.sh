#!/usr/bin/env bash
set -euo pipefail

version="${TAURI_CLI_VERSION:-2.13.0}"
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
cargo_bin="$cargo_home/bin"
mkdir -p "$cargo_bin"

if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$cargo_bin" >>"$GITHUB_PATH"
fi
export PATH="$cargo_bin:$PATH"

target=""
archive_ext="zip"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64 | Darwin-aarch64)
    target="aarch64-apple-darwin"
    ;;
  Darwin-x86_64)
    target="x86_64-apple-darwin"
    ;;
  Linux-x86_64)
    target="x86_64-unknown-linux-gnu"
    archive_ext="tgz"
    ;;
  Linux-aarch64)
    target="aarch64-unknown-linux-gnu"
    archive_ext="tgz"
    ;;
esac

# The release jobs run this binary next to the signing keys, so an upstream
# archive is installed only when its sha256 is listed here. A version or host
# without an entry is built from crates.io. To move the pin, add the new
# version's digests from the tauri-cli-v<version> release.
expected_sha256=""
case "$version/$target" in
  2.13.0/aarch64-apple-darwin) expected_sha256=222e3bf173cb79d80075dcabdc8df6c4def0776bdcd9229893cb410c64b635f4 ;;
  2.13.0/x86_64-apple-darwin) expected_sha256=afc5a3ac0bf7f598048ac185bbd86a287eb38b565ab39794de2cd121a4f6626c ;;
  2.13.0/x86_64-unknown-linux-gnu) expected_sha256=b1c20ce3911604d27a61b7c7db67bf621e316c6e9d75f52c4b77d78c7069d42a ;;
  2.13.0/aarch64-unknown-linux-gnu) expected_sha256=b10e939afea858b388d9383fdf2a3d045d024ade5bcae5045251b1c0b9a3562e ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

installed_version() {
  cargo tauri --version 2>/dev/null | awk '{print $2}'
}

install_from_crates() {
  cargo install tauri-cli --version "$version" --locked --force
}

if [[ -n "$expected_sha256" ]]; then
  # Always reinstall from the checked archive. A cargo-tauri restored by
  # rust-cache has no digest to compare against.
  asset="cargo-tauri-$target.$archive_ext"
  url="https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v$version/$asset"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT

  echo "Installing Tauri CLI v$version for $target from $url"
  if curl --retry 5 --retry-all-errors --connect-timeout 15 -fsSL "$url" -o "$tmp/$asset"; then
    actual_sha256="$(sha256_of "$tmp/$asset")"
    if [[ "$actual_sha256" != "$expected_sha256" ]]; then
      echo "::error::$asset sha256 is $actual_sha256, expected $expected_sha256"
      exit 1
    fi
    mkdir "$tmp/extracted"
    case "$archive_ext" in
      zip) unzip -q -o "$tmp/$asset" -d "$tmp/extracted" ;;
      tgz) tar -xzf "$tmp/$asset" -C "$tmp/extracted" ;;
    esac
    cargo_tauri="$(find "$tmp/extracted" -type f -name cargo-tauri -print -quit)"
    if [[ -z "$cargo_tauri" ]]; then
      echo "::error::$asset did not contain cargo-tauri"
      exit 1
    fi
    install -m 755 "$cargo_tauri" "$cargo_bin/cargo-tauri"
  else
    echo "::warning::Tauri CLI download failed; building tauri-cli $version from crates.io"
    install_from_crates
  fi
elif [[ -x "$cargo_bin/cargo-tauri" && "$(installed_version)" == "$version" ]]; then
  echo "Tauri CLI v$version is already installed at $cargo_bin/cargo-tauri"
else
  echo "No checked Tauri CLI archive for v$version on $(uname -s)-$(uname -m); building tauri-cli from crates.io"
  install_from_crates
fi

# A failed replacement must not leave an older cargo-tauri to do the build.
found="$(installed_version || true)"
if [[ "$found" != "$version" ]]; then
  echo "::error::cargo tauri reports '${found:-nothing}', expected $version"
  exit 1
fi
cargo tauri --version
