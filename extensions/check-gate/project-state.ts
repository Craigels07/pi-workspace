// Prints a hash of the project's list of files: names, types, permissions, sizes, times and link targets.
// The second time (%C@) also shows an edit that keeps the size and sets the first time back.
// It runs in the sandbox, reads no file content, follows no links and writes nothing.
//
// The names come from Git, without the files Git ignores. Submodules and nested repositories count as
// plain folders. Without Git, every file counts except those in .git and node_modules. The details are
// read in parallel, because that is slow on a Windows drive.
export const stateCommand = `
set -o pipefail
names() {
  if git rev-parse --git-dir >/dev/null 2>&1; then
    git -c core.fsmonitor=false ls-files -z --cached --others --exclude-standard | sed -z 's|^|./|'
  else
    find . \\( -name .git -o -name node_modules \\) -prune -o ! -type d -print0
  fi
}
names | LC_ALL=C sort -zu -S 100M | xargs -0 -r -n 100 -P 8 bash -c '
  find "$@" \\( -name .git -o -name node_modules \\) -prune -o ! -type d -printf "%y %m %s %T@ %C@ %p\\\\0%l\\\\0" 2>/dev/null | sha256sum
' _ | LC_ALL=C sort | sha256sum`;
