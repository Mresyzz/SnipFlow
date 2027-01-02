#!/bin/sh
# SnipFlow installer for Linux and macOS
set -eu

REPO="Mresyzz/SnipFlow"
FALLBACK_VERSION="v0.9.3"

VARIANT="${SNIPFLOW_VARIANT:-desktop}"
case "$VARIANT" in
  desktop)
    BINARY_NAME="snipflow"
    ;;
  cli)
    BINARY_NAME="snipflow-cli"
    ;;
  *)
    echo "[!] Invalid SNIPFLOW_VARIANT='${VARIANT}' (expected 'desktop' or 'cli')." >&2
    exit 1
    ;;
esac

NO_FALLBACK="${SNIPFLOW_NO_FALLBACK:-0}"
STRICT_VERSION=0
if [ -n "${SNIPFLOW_VERSION:-}" ] || [ "$NO_FALLBACK" = "1" ]; then
  STRICT_VERSION=1
fi

INSTALL_DIR="${SNIPFLOW_INSTALL_DIR:-"$HOME/.local/bin"}"
mkdir -p "$INSTALL_DIR"

OS_RAW="$(uname -s)"
case "$OS_RAW" in
  Linux*)  OS="linux" ;;
  Darwin*) OS="darwin" ;;
  MINGW*|MSYS*|CYGWIN*) OS="windows" ;;
  *)
    echo "[!] Unsupported OS: $OS_RAW" >&2
    exit 1
    ;;
esac

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x86_64" ;;
  aarch64|arm64) ARCH="aarch64" ;;
  *)
    echo "[!] Unsupported arch: $ARCH_RAW" >&2
    exit 1
    ;;
esac

if [ "$OS" = "linux" ]; then
  if [ "$ARCH" = "x86_64" ]; then
    if [ "$VARIANT" = "cli" ]; then
      TARGET="x86_64-unknown-linux-musl"
      ARCHIVE_PREFIX="snipflow-cli"
    else
      TARGET="x86_64-unknown-linux-gnu"
      ARCHIVE_PREFIX="snipflow"
    fi
  else
    echo "[!] Pre-built Linux binaries require x86_64." >&2
    exit 1
  fi
elif [ "$OS" = "darwin" ]; then
  ARCHIVE_PREFIX="snipflow"
  if [ "$ARCH" = "aarch64" ]; then
    TARGET="aarch64-apple-darwin"
  else
    TARGET="x86_64-apple-darwin"
  fi
else
  echo "[!] For Windows, download the zip from https://github.com/${REPO}/releases" >&2
  exit 1
fi

if command -v curl >/dev/null 2>&1; then
  DOWNLOADER="curl"
elif command -v wget >/dev/null 2>&1; then
  DOWNLOADER="wget"
else
  echo "[!] Need curl or wget in PATH." >&2
  if [ -f /etc/alpine-release ]; then
    echo "[*] Install on Alpine: apk add curl" >&2
  elif [ -f /etc/debian_version ]; then
    echo "[*] Install on Debian/Ubuntu: apt-get update && apt-get install -y curl" >&2
  fi
  exit 1
fi

if ! command -v tar >/dev/null 2>&1; then
  echo "[!] Need tar in PATH." >&2
  if [ -f /etc/alpine-release ]; then
    echo "[*] Install on Alpine: apk add tar" >&2
  fi
  exit 1
fi

VERSION="${SNIPFLOW_VERSION:-}"
if [ -z "$VERSION" ]; then
  if [ "$DOWNLOADER" = "curl" ]; then
    LATEST_JSON="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null || true)"
  else
    LATEST_JSON="$(wget -qO- "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null || true)"
  fi

  if [ -n "$LATEST_JSON" ]; then
    VERSION="$(printf '%s\n' "$LATEST_JSON" | grep '"tag_name":' | head -n 1 | sed -E 's/.*"tag_name":[[:space:]]*"([^"]+)".*/\1/')"
  fi

  if [ -z "$VERSION" ]; then
    if [ "$STRICT_VERSION" = "1" ]; then
      echo "[!] Failed to resolve latest release version and fallback is disabled." >&2
      exit 1
    fi
    VERSION="$FALLBACK_VERSION"
  fi
fi

ARCHIVE_NAME="${ARCHIVE_PREFIX}-${VERSION}-${TARGET}.tar.gz"
DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${VERSION}/${ARCHIVE_NAME}"

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t snipflow-install)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

echo "[*] Installing SnipFlow (${VARIANT}) ${VERSION} (${TARGET})"
echo "[*] Downloading ${DOWNLOAD_URL}"

download_asset() {
  _url="$1"
  _dest="$2"
  if [ "$DOWNLOADER" = "curl" ]; then
    curl -fL --retry 3 --retry-delay 2 --connect-timeout 10 "$_url" -o "$_dest" 2>/dev/null
  else
    wget -q "$_url" -O "$_dest" 2>/dev/null
  fi
}

if ! download_asset "$DOWNLOAD_URL" "$TMP_DIR/archive.tar.gz"; then
  if [ "$STRICT_VERSION" = "1" ]; then
    echo "[!] Failed to download ${ARCHIVE_NAME} for exact version ${VERSION} (fallback disabled)." >&2
    exit 1
  fi

  echo "[!] Asset for ${VERSION} not available yet, checking older releases..."

  if [ "$DOWNLOADER" = "curl" ]; then
    ALL_RELEASES="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases" 2>/dev/null || true)"
  else
    ALL_RELEASES="$(wget -qO- "https://api.github.com/repos/${REPO}/releases" 2>/dev/null || true)"
  fi

  ALT_VERSION="$(printf '%s\n' "$ALL_RELEASES" | grep -B 15 -F "${TARGET}.tar.gz" | grep '"tag_name":' | head -n 1 | sed -E 's/.*"tag_name":[[:space:]]*"([^"]+)".*/\1/' || true)"

  if [ -n "$ALT_VERSION" ] && [ "$ALT_VERSION" != "$VERSION" ]; then
    echo "[*] Falling back to ${ALT_VERSION}"
    ARCHIVE_NAME="${ARCHIVE_PREFIX}-${ALT_VERSION}-${TARGET}.tar.gz"
    ALT_URL="https://github.com/${REPO}/releases/download/${ALT_VERSION}/${ARCHIVE_NAME}"
    if ! download_asset "$ALT_URL" "$TMP_DIR/archive.tar.gz"; then
      echo "[!] Failed to download ${ALT_VERSION}." >&2
      exit 1
    fi
    VERSION="$ALT_VERSION"
  else
    echo "[!] Download failed. Check https://github.com/${REPO}/releases" >&2
    exit 1
  fi
fi

CHECKSUMS_URL="https://github.com/${REPO}/releases/download/${VERSION}/checksums.txt"
if ! download_asset "$CHECKSUMS_URL" "$TMP_DIR/checksums.txt"; then
  echo "[!] Failed to download checksums.txt for ${VERSION}." >&2
  exit 1
fi

EXPECTED_HASH="$(awk -v name="$ARCHIVE_NAME" '$2 == name || $2 == ("*" name) { print tolower($1); exit }' "$TMP_DIR/checksums.txt")"
case "$EXPECTED_HASH" in
  ""|*[!0-9a-f]*)
    echo "[!] Checksum entry missing or invalid for ${ARCHIVE_NAME}." >&2
    exit 1
    ;;
  *)
    if [ "${#EXPECTED_HASH}" -ne 64 ]; then
      echo "[!] Invalid SHA256 digest length for ${ARCHIVE_NAME}." >&2
      exit 1
    fi
    ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "$TMP_DIR/archive.tar.gz" | awk '{ print tolower($1) }')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "$TMP_DIR/archive.tar.gz" | awk '{ print tolower($1) }')"
else
  echo "[!] Need sha256sum or shasum in PATH to verify download integrity." >&2
  exit 1
fi

if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  echo "[!] SHA256 verification failed for ${ARCHIVE_NAME}!" >&2
  echo "    expected: $EXPECTED_HASH" >&2
  echo "    actual:   $ACTUAL_HASH" >&2
  exit 1
fi
echo "[OK] SHA256 verified for ${ARCHIVE_NAME}"

# --no-same-owner prevents chown EPERM inside unprivileged containers
if tar --help 2>&1 | grep -q -- '--no-same-owner'; then
  tar -xzf "$TMP_DIR/archive.tar.gz" --no-same-owner -C "$TMP_DIR"
else
  tar -xzf "$TMP_DIR/archive.tar.gz" -C "$TMP_DIR" 2>/dev/null || tar -xzf "$TMP_DIR/archive.tar.gz" --no-same-owner -C "$TMP_DIR"
fi

if [ ! -f "$TMP_DIR/$BINARY_NAME" ]; then
  FOUND_BIN="$(find "$TMP_DIR" -type f -name "$BINARY_NAME" | head -n 1)"
  if [ -n "$FOUND_BIN" ]; then
    cp "$FOUND_BIN" "$TMP_DIR/$BINARY_NAME"
  else
    echo "[!] Binary '$BINARY_NAME' missing in archive." >&2
    exit 1
  fi
fi

chmod +x "$TMP_DIR/$BINARY_NAME"
mv "$TMP_DIR/$BINARY_NAME" "$INSTALL_DIR/$BINARY_NAME"
echo "[OK] Installed to $INSTALL_DIR/$BINARY_NAME"

if [ "$VARIANT" = "desktop" ]; then
  FOUND_CLI="$(find "$TMP_DIR" -type f -name "snipflow-cli" | head -n 1 || true)"
  if [ -n "$FOUND_CLI" ]; then
    cp "$FOUND_CLI" "$TMP_DIR/snipflow-cli.install"
    chmod +x "$TMP_DIR/snipflow-cli.install"
    mv "$TMP_DIR/snipflow-cli.install" "$INSTALL_DIR/snipflow-cli"
    echo "[OK] Installed companion CLI to $INSTALL_DIR/snipflow-cli"
  fi
fi

if [ "$VARIANT" = "desktop" ] && [ "$OS" = "linux" ] && [ -f /etc/alpine-release ]; then
  if [ ! -f /lib/ld-linux-x86-64.so.2 ] && [ ! -f /usr/glibc-compat/lib/ld-linux-x86-64.so.2 ]; then
    echo "[*] Alpine detected (glibc desktop build): install compatibility via 'apk add gcompat'"
  fi
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo ""
  echo "[!] ffmpeg not found in PATH."
  if [ -f /etc/os-release ]; then
    . /etc/os-release 2>/dev/null || true
    DISTRO_ID="${ID:-}"
  else
    DISTRO_ID=""
  fi

  case "$DISTRO_ID" in
    alpine)
      echo "[*] Install: apk add ffmpeg"
      ;;
    debian|ubuntu|linuxmint|pop)
      echo "[*] Install: sudo apt-get update && sudo apt-get install -y ffmpeg"
      ;;
    arch|manjaro)
      echo "[*] Install: sudo pacman -S ffmpeg"
      ;;
    fedora|rhel|centos)
      echo "[*] Install: sudo dnf install -y ffmpeg"
      ;;
    *)
      if [ "$OS" = "darwin" ]; then
        echo "[*] Install: brew install ffmpeg"
      else
        echo "[*] Install ffmpeg via your package manager."
      fi
      ;;
  esac
fi

case ":${PATH}:" in
  *:"${INSTALL_DIR}":*) ;;
  *)
    echo ""
    echo "[*] Add $INSTALL_DIR to PATH:"
    echo "    export PATH=\"$INSTALL_DIR:\$PATH\""
    ;;
esac

echo ""
echo "[OK] Done."
