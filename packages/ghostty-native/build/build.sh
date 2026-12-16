#!/usr/bin/env bash
# Build ghostty-native N-API bindings for termless.
#
# Ghostty's terminal emulation core is compiled directly as a Zig dependency
# (not a separate shared library). The build:
#   1. Fetches the pinned Ghostty source with Nix
#   2. Builds napigen N-API bindings with ghostty as a Zig module
#   3. Copies the .node file to the package root
#
# Requirements:
#   - Nix with flakes enabled (uses ghostty's nix flake for correct SDK setup)
#   - Internet access for the pinned source and Zig dependencies on a cold cache
#
# Usage:
#   cd packages/ghostty-native && bash build/build.sh
#
# Output:
#   termless-ghostty-native.node (in package root)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NATIVE_DIR="$PKG_DIR/native"
TERMLESS_DIR="$(cd "$PKG_DIR/../.." && pwd)"
BUILD_JOBS="${TERMLESS_BUILD_JOBS:-2}"

echo "Building @termless/ghostty-native..."

# ─── Phase 1: Ensure ghostty source is available ─────────

echo
echo "Phase 1: Fetching pinned Ghostty source..."
GHOSTTY_DIR=$(nix --option max-jobs "$BUILD_JOBS" --option cores "$BUILD_JOBS" build \
  --no-link --no-write-lock-file --print-out-paths "$TERMLESS_DIR#ghostty-vt-source")
GHOSTTY_LINK="$NATIVE_DIR/.ghostty-source"
if [[ -e "$GHOSTTY_LINK" && ! -L "$GHOSTTY_LINK" ]]; then
  echo "ERROR: Ghostty source link is occupied by $GHOSTTY_LINK" >&2
  exit 1
fi
ln -sfn "$GHOSTTY_DIR" "$GHOSTTY_LINK"

# ─── Phase 2: Build N-API bindings ───────────────────────

echo
echo "Phase 2: Building N-API bindings (ghostty compiled as Zig dependency)..."
echo "  Using ghostty's nix flake for correct Zig version and SDK setup."
echo "  This may take a few minutes on first build."

cd "$NATIVE_DIR"

# Use ghostty's nix flake to get the correct Zig version and macOS SDK setup.
# Ghostty requires specific Zig and SDK versions that its flake provides.
# We unset SDKROOT/DEVELOPER_DIR so zig finds the system SDK via xcrun
# (ghostty's build.zig eagerly evaluates XCFramework targets on macOS).
nix --accept-flake-config --option max-jobs "$BUILD_JOBS" --option cores "$BUILD_JOBS" develop \
  --no-write-lock-file "path:$GHOSTTY_DIR" --command env -u SDKROOT -u DEVELOPER_DIR zig build "-j$BUILD_JOBS" --release=fast || {
  echo
  echo "ERROR: Failed to build N-API bindings."
  echo
  echo "  The build uses ghostty's nix flake for Zig and SDK setup."
  echo "  Make sure you have nix with flakes enabled."
  exit 1
}

# ─── Phase 3: Copy output ────────────────────────────────

echo
echo "Phase 3: Copying output..."

NODE_FILE=""

# Check zig-out for the .node file
if [[ -f "$NATIVE_DIR/zig-out/lib/termless-ghostty-native.node" ]]; then
  NODE_FILE="$NATIVE_DIR/zig-out/lib/termless-ghostty-native.node"
fi

# Try .dylib/.so
if [[ -z "$NODE_FILE" ]]; then
  NODE_FILE=$(find "$NATIVE_DIR/zig-out/lib" -maxdepth 1 -name "libtermless_ghostty_native*" \( -name "*.dylib" -o -name "*.so" \) 2>/dev/null | head -1)
fi

if [[ -z "$NODE_FILE" ]]; then
  echo "ERROR: No output binary found."
  ls -la "$NATIVE_DIR/zig-out/lib/" 2>/dev/null || echo "(zig-out/lib/ does not exist)"
  exit 1
fi

cp "$NODE_FILE" "$PKG_DIR/termless-ghostty-native.node"
ZIG_VERSION=$(nix --accept-flake-config --option max-jobs "$BUILD_JOBS" --option cores "$BUILD_JOBS" develop \
  --no-write-lock-file "path:$GHOSTTY_DIR" --command zig version)
bun "$SCRIPT_DIR/write-receipt.ts" "$PKG_DIR/termless-ghostty-native.node" "$GHOSTTY_DIR" "$ZIG_VERSION"
SIZE=$(du -h "$PKG_DIR/termless-ghostty-native.node" | cut -f1)
echo "  termless-ghostty-native.node ($SIZE)"
echo
echo "Build complete."
