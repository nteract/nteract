#!/usr/bin/env bash
set -euo pipefail

# Tauri CLI 2.13.0 runs downloaded helpers while it bundles an AppImage, in the
# step that holds the updater signing key, and ships AppRun inside the bundle.
# It downloads a helper without a digest only when its tools cache lacks the
# file, so fill the cache with checked copies before the build.
#
#   install-appimage-tools.sh           fill the cache
#   install-appimage-tools.sh --verify  fail unless the cache holds these files and no others
#
# The paths are the bundler's cache layout and move with the CLI pin. Run
# --verify after the build: a file the bundler fetched for itself fails it.
# linuxdeploy-plugin-appimage has no versioned release. When upstream
# republishes it, the install fails until the digest here is reviewed and updated.

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    arch=x86_64
    apprun_sha256=f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f
    linuxdeploy_sha256=36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62
    plugin_sha256=49d6a17160675a6bd1781699aae6bdf7692d98552e02a3671d2183d10547842e
    ;;
  Linux-aarch64)
    arch=aarch64
    apprun_sha256=072f17c0895a85c490282fe5395c5007e5fc75da727e553b3b8fb680feb11578
    linuxdeploy_sha256=556ab80baa98e600aa80f0dcedfb70bca0e1ce7e9f147fb345be3fcc3e91b2b1
    plugin_sha256=518f4b49a561c157b23fd1ba4e857b8fa2271a038ac711bdedab6f018acbe7e5
    ;;
  *)
    echo "AppImage packaging tools are for Linux x86_64 or aarch64, not $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

linuxdeploy_commit=07333c6
tools_dir="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"

# One helper per line: sha256, path in the tools cache, download URL.
tools() {
  local tauri=https://github.com/tauri-apps/binary-releases/releases/download
  local plugin=https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download
  echo "$apprun_sha256 AppRun-$arch $tauri/apprun-old/AppRun-$arch"
  echo "$linuxdeploy_sha256 linuxdeploy-$linuxdeploy_commit-$arch/linuxdeploy-$linuxdeploy_commit-$arch.AppImage $tauri/linuxdeploy-$linuxdeploy_commit/linuxdeploy-$arch.AppImage"
  echo "$plugin_sha256 linuxdeploy-plugin-appimage-$arch/linuxdeploy-plugin-appimage.AppImage $plugin/continuous/linuxdeploy-plugin-appimage-$arch.AppImage"
}

require_sha256() {
  local actual
  actual="$(sha256sum "$2" | awk '{print $1}')"
  if [[ "$actual" != "$1" ]]; then
    echo "::error::$2 sha256 is $actual, expected $1"
    exit 1
  fi
}

case "${1:-}" in
  "")
    workdir="$(mktemp -d)"
    trap 'rm -rf "$workdir"' EXIT
    while read -r sha256 path url; do
      curl --fail --silent --show-error --location --retry 3 "$url" --output "$workdir/download"
      require_sha256 "$sha256" "$workdir/download"
      mkdir -p "$(dirname "$tools_dir/$path")"
      install -m 755 "$workdir/download" "$tools_dir/$path"
      echo "Installed $path"
    done < <(tools)
    ;;
  --verify)
    while read -r sha256 path url; do
      if [[ ! -f "$tools_dir/$path" ]]; then
        echo "::error::$tools_dir/$path is missing"
        exit 1
      fi
      require_sha256 "$sha256" "$tools_dir/$path"
    done < <(tools)
    expected="$(tools | awk '{print $2}' | sort)"
    present="$(cd "$tools_dir" && find . -type f | sed 's|^\./||' | sort)"
    if [[ "$present" != "$expected" ]]; then
      echo "::error::the Tauri tools cache holds files this script did not install"
      echo "$present"
      exit 1
    fi
    echo "The Tauri tools cache holds only the checked AppImage tools"
    ;;
  *)
    echo "usage: install-appimage-tools.sh [--verify]" >&2
    exit 2
    ;;
esac
