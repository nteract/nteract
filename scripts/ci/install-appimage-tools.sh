#!/usr/bin/env bash
set -euo pipefail

# An AppImage build runs downloaded helpers in the step that holds the updater
# signing key, and ships two of them: AppRun inside the bundle and the type 2
# runtime as the first bytes of the file. Tauri CLI 2.13.0 downloads a helper
# without a digest only when its tools cache lacks the file, and appimagetool
# downloads the runtime unless it is handed one. Fill the cache with checked
# copies before the build and point LDAI_RUNTIME_FILE at the checked runtime.
#
#   install-appimage-tools.sh                      fill the cache
#   install-appimage-tools.sh --verify <AppImage>  check the cache and the built AppImage
#
# The paths are the bundler's cache layout and move with the CLI pin. Run
# --verify after the build: it fails on a file the bundler fetched for itself
# and on an AppImage that starts with any other runtime. appimagetool writes the
# AppImage's MD5 digest into the runtime's .digest_md5 section after embedding
# it, so the comparison skips that section and nothing else. It also fills
# .upd_info, .sha256_sig and .sig_key when LDAI_UPDATE_INFORMATION,
# LDAI_GUESS_UPDATE_INFORMATION or LDAI_SIGN is set; the release builds set
# none of them, so those sections must match the checked runtime.
# Tauri and appimagetool both take the plugin and the runtime from rolling
# "continuous" releases. When upstream republishes one, the install fails until
# the digest here is reviewed and updated.

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    arch=x86_64
    apprun_sha256=f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f
    linuxdeploy_sha256=36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62
    plugin_sha256=49d6a17160675a6bd1781699aae6bdf7692d98552e02a3671d2183d10547842e
    runtime_sha256=617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46
    ;;
  Linux-aarch64)
    arch=aarch64
    apprun_sha256=072f17c0895a85c490282fe5395c5007e5fc75da727e553b3b8fb680feb11578
    linuxdeploy_sha256=556ab80baa98e600aa80f0dcedfb70bca0e1ce7e9f147fb345be3fcc3e91b2b1
    plugin_sha256=518f4b49a561c157b23fd1ba4e857b8fa2271a038ac711bdedab6f018acbe7e5
    runtime_sha256=9a72a744d221576c9347ec074243acc5c3c7568896b12714e0e82e9f0bf47900
    ;;
  *)
    echo "AppImage packaging tools are for Linux x86_64 or aarch64, not $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

linuxdeploy_commit=07333c6

# The bundler ignores a relative XDG_CACHE_HOME, so this does too.
cache_home="${XDG_CACHE_HOME:-}"
if [[ "$cache_home" != /* ]]; then
  cache_home="$HOME/.cache"
fi
tools_dir="$cache_home/tauri"
runtime="$tools_dir/type2-runtime-$arch"

# A symlink in the cache could send a write, or a check, somewhere else.
refuse_symlink() {
  if [[ -L "$1" ]]; then
    echo "::error::$1 is a symlink"
    exit 1
  fi
}

# One file per line: sha256, path in the tools cache, download URL.
tools() {
  local tauri=https://github.com/tauri-apps/binary-releases/releases/download
  local plugin=https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download
  local type2=https://github.com/AppImage/type2-runtime/releases/download
  echo "$apprun_sha256 AppRun-$arch $tauri/apprun-old/AppRun-$arch"
  echo "$linuxdeploy_sha256 linuxdeploy-$linuxdeploy_commit-$arch/linuxdeploy-$linuxdeploy_commit-$arch.AppImage $tauri/linuxdeploy-$linuxdeploy_commit/linuxdeploy-$arch.AppImage"
  echo "$plugin_sha256 linuxdeploy-plugin-appimage-$arch/linuxdeploy-plugin-appimage.AppImage $plugin/continuous/linuxdeploy-plugin-appimage-$arch.AppImage"
  echo "$runtime_sha256 type2-runtime-$arch $type2/continuous/runtime-$arch"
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
    refuse_symlink "$cache_home"
    refuse_symlink "$tools_dir"
    while read -r sha256 path url; do
      curl --fail --silent --show-error --location --retry 3 "$url" --output "$workdir/download"
      require_sha256 "$sha256" "$workdir/download"
      refuse_symlink "$(dirname "$tools_dir/$path")"
      refuse_symlink "$tools_dir/$path"
      mkdir -p "$(dirname "$tools_dir/$path")"
      install -m 755 "$workdir/download" "$tools_dir/$path"
      echo "Installed $path"
    done < <(tools)
    if [[ -n "${GITHUB_ENV:-}" ]]; then
      echo "LDAI_RUNTIME_FILE=$runtime" >>"$GITHUB_ENV"
    fi
    ;;
  --verify)
    appimage="${2:-}"
    if [[ $# -ne 2 || ! -f "$appimage" || -L "$appimage" ]]; then
      echo "::error::--verify takes the one AppImage the build produced"
      exit 1
    fi
    refuse_symlink "$cache_home"
    refuse_symlink "$tools_dir"
    while read -r sha256 path url; do
      if [[ ! -f "$tools_dir/$path" || -L "$tools_dir/$path" ]]; then
        echo "::error::$tools_dir/$path is not a regular file"
        exit 1
      fi
      require_sha256 "$sha256" "$tools_dir/$path"
    done < <(tools)
    expected="$(tools | awk '{print $2}' | sort)"
    present="$(cd "$tools_dir" && find . ! -type d | sed 's|^\./||' | sort)"
    if [[ "$present" != "$expected" ]]; then
      echo "::error::the Tauri tools cache holds entries this script did not install"
      echo "$present"
      exit 1
    fi
    python3 -I - "$runtime" "$appimage" <<'PY'
import struct
import sys

DIGEST = b".digest_md5"
runtime_path, appimage_path = sys.argv[1:]
with open(runtime_path, "rb") as file:
    runtime = bytearray(file.read())
with open(appimage_path, "rb") as file:
    head = bytearray(file.read(len(runtime)))


def fail(message):
    print(f"::error::{appimage_path}: {message}")
    sys.exit(1)


if runtime[:6] != b"\x7fELF\x02\x01":
    fail("the checked runtime is not a little-endian ELF64 file")
if len(head) != len(runtime):
    fail("shorter than the checked type 2 runtime")
shoff, = struct.unpack_from("<Q", runtime, 0x28)
shentsize, shnum, shstrndx = struct.unpack_from("<HHH", runtime, 0x3A)
if shentsize != 64 or shoff + shnum * 64 > len(runtime) or shstrndx >= shnum:
    fail("the checked runtime has no readable section table")


SHT_NOBITS = 8


# A NOBITS section such as .bss has a size but no bytes in the file.
def section(index):
    name, kind, _, _, offset, size = struct.unpack_from("<IIQQQQ", runtime, shoff + index * 64)
    return name, kind, offset, size


def file_bytes(index):
    _, kind, offset, size = section(index)
    if kind == SHT_NOBITS or offset + size > len(runtime):
        fail(f"section {index} of the checked runtime has no bytes in the file")
    return offset, size


names_offset, names_size = file_bytes(shstrndx)
names = bytes(runtime[names_offset:names_offset + names_size])
digests = [index for index in range(shnum) if names[section(index)[0]:names.index(b"\0", section(index)[0])] == DIGEST]
if len(digests) != 1:
    fail("the checked runtime does not have exactly one .digest_md5 section")
offset, size = file_bytes(digests[0])
runtime[offset:offset + size] = bytes(size)
head[offset:offset + size] = bytes(size)
if head != runtime:
    first = next(i for i, (a, b) in enumerate(zip(head, runtime)) if a != b)
    fail(f"does not start with the checked type 2 runtime; first difference at byte {first}, outside .digest_md5")
PY
    echo "Verified the AppImage tools cache and the embedded runtime"
    ;;
  *)
    echo "usage: install-appimage-tools.sh [--verify <AppImage>]" >&2
    exit 2
    ;;
esac
