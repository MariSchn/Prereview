#!/bin/sh
# Builds Prereview and installs it in Cursor and VS Code, here and on the given SSH hosts.
# Usage: npm run install:editors -- [host...]
set -e
cd "$(dirname "$0")/.."

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
vsix="$dir/prereview.vsix"

npm run package -- -o "$vsix"

# The servers on a host are the ones for the local editors' commits.
servers=""
if command -v cursor > /dev/null; then
  cursor --install-extension "$vsix" --force
  commit=$(cursor --version | sed -n 2p)
  servers="$servers ~/.cursor-server/bin/*/$commit/bin/cursor-server"
fi
if command -v code > /dev/null; then
  code --install-extension "$vsix" --force
  commit=$(code --version | sed -n 2p)
  servers="$servers ~/.vscode-server/cli/servers/Stable-$commit/server/bin/code-server ~/.vscode-server/bin/$commit/bin/code-server"
fi

for host in "$@"; do
  echo "Installing on $host"
  ssh -o ConnectTimeout=10 "$host" "
    set -e
    dir=\$(mktemp -d)
    trap 'rm -rf \"\$dir\"' EXIT
    cat > \"\$dir/prereview.vsix\"
    found=
    for server in $servers; do
      [ -x \"\$server\" ] || continue
      echo \"Using \$server\"
      \"\$server\" --install-extension \"\$dir/prereview.vsix\" --force
      found=1
    done
    [ -n \"\$found\" ] || { echo 'No server for your Cursor or VS Code version. Connect to the host once, then retry.' >&2; exit 1; }
  " < "$vsix"
done

echo "Run 'Developer: Reload Window' in open windows to use the new build."
