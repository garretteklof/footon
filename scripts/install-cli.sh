#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
bun_bin="${BUN:-bun}"
command -v "$bun_bin" >/dev/null 2>&1 || {
  echo "footon: bun was not found; install Bun or set BUN=/path/to/bun" >&2
  exit 1
}

cd "$root"

# The packed install resolves the CLI's imports from the root manifest, so it
# must list every runtime dependency the CLI declares.
"$bun_bin" -e '
  const cli = require("./cli/package.json");
  const root = require("./package.json");
  const missing = Object.keys(cli.dependencies ?? {}).filter(name => !(name in (root.dependencies ?? {})));
  if (missing.length) {
    console.error(`footon: package.json dependencies are missing: ${missing.join(", ")}`);
    process.exit(1);
  }
' || exit 1

"$bun_bin" install --frozen-lockfile --no-env-file >/dev/null
"$bun_bin" run build >/dev/null

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
"$bun_bin" pm pack --destination "$tmp" --quiet >/dev/null
tarball=$(find "$tmp" -maxdepth 1 -name '*.tgz' -print -quit)
[ -n "$tarball" ] || { echo "footon: bun pm pack produced no tarball" >&2; exit 1; }
"$bun_bin" add -g "$tarball" >/dev/null

global_bin=$("$bun_bin" pm bin -g)
global_root="$(dirname "$global_bin")/install/global/node_modules/footon"

# An older local install could have hardlinked private state into the package.
rm -f "$global_root/config.local.json" "$global_root/garrett.json" \
  "$global_root/settings.json" "$global_root/garmin_tokens.json"

# A hand-made shim in ~/.local/bin shadows Bun's global bin and is not updated.
shim="$HOME/.local/bin/footon"
if [ -L "$shim" ] && [ "$(readlink -f "$shim")" = "$root/cli/src/index.ts" ]; then
  rm -f "$shim"
fi

# Verify the packed install, not the checkout: help, and migrations from a
# throwaway home so the bundled Drizzle folder is exercised.
(cd "$tmp" && "$global_bin/footon" --help >/dev/null)
(cd "$tmp" && (unset FOOTON_DB_PATH; FOOTON_HOME="$tmp/home" "$global_bin/footon" system init --json >/dev/null))

case ":$PATH:" in
  *":$global_bin:"*) ;;
  *) echo "footon: add $global_bin to PATH" >&2 ;;
esac
echo "footon: installed $global_bin/footon"
