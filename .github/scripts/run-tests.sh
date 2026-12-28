#!/usr/bin/env bash
set -euo pipefail
# Run the tracked "*.test.sh" and "*.test.ts" files of the repository, or only the
# paths given as arguments relative to its root, each in a throwaway podman container
# without network and with the repository mounted read-only.
# cspell:ignore abrt endgroup
root="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
cd "${root}"
node_image='ghcr.io/megalomania428/node-builder:latest'
container=''
failed=()
declare -A images=()
# Workflow commands need "%", CR and LF escaped in messages, and also ":" and "," in
# properties such as "file".
escape() {
  local s="${1//\%/%25}"
  s="${s//$'\r'/%0D}"
  printf '%s' "${s//$'\n'/%0A}"
}
property() {
  local s
  s="$(escape "$1")"
  s="${s//:/%3A}"
  printf '%s' "${s//,/%2C}"
}
# Choose the image and the command of a test by its name; a new kind of test is a new
# branch here.
pick() {
  case "$1" in
  *.test.sh)
    image="${node_image}"
    cmd=(bash "$1")
    ;;
  *.test.ts)
    image="${node_image}"
    cmd=(node --test "$1")
    ;;
  *) return 1 ;;
  esac
}
remove_container() {
  # podman 3.4 has no "rm --time", kill first so that "rm -f" does not wait to stop
  podman kill "${container}" >/dev/null 2>&1 || true
  podman rm -f "${container}" >/dev/null 2>&1 || true
}
cleanup() {
  local pid
  # a repeated signal must not interrupt the cleanup
  trap '' INT QUIT ABRT TERM
  [[ -n "${container}" ]] || return 0
  # a signal may come before "$!" is saved, so the client is taken from the running
  # jobs and stopped first, so that it cannot create the container after the cleanup
  pid="$(jobs -pr)"
  if [[ -n "${pid}" ]]; then
    kill "${pid}" 2>/dev/null || true
    remove_container
    wait "${pid}" 2>/dev/null || true
  fi
  remove_container
}
# A signal exits through the EXIT trap, so the container of the current test is
# removed once and the remaining tests are skipped.
trap cleanup EXIT
trap 'exit 1' INT QUIT ABRT TERM
if (($# > 0)); then
  tests=("$@")
else
  # NUL separators keep any tracked name intact, and waiting for the process
  # substitution fails the script when git fails
  mapfile -d '' tests < <(git ls-files -z -- '*.test.sh' '*.test.ts')
  wait "$!"
fi
if ((${#tests[@]} == 0)); then
  echo '::error::no tests to run'
  exit 1
fi
for path in "${tests[@]}"; do
  if pick "${path}"; then
    images["${image}"]=1
  fi
done
for image in "${!images[@]}"; do
  echo "::group::pull ${image}"
  if ! podman pull "${image}"; then
    echo '::endgroup::'
    echo "::error::cannot pull ${image}"
    exit 1
  fi
  echo '::endgroup::'
done
n=0
for path in "${tests[@]}"; do
  n=$((n + 1))
  if ! pick "${path}"; then
    echo "::error file=$(property "${path}")::unknown test type of $(escape "${path}")"
    failed+=("${path}")
    continue
  fi
  rc=0
  container="run-tests-${GITHUB_RUN_ID:-$$}-${n}-${RANDOM}"
  echo "::group::$(escape "${path}")"
  # in the background, so the traps fire while the test runs
  podman run --rm --pull=never --network=none --name "${container}" \
    -v "${root}:/repo:ro" -w /repo "${image}" "${cmd[@]}" &
  wait "$!" || rc=$?
  container=''
  echo '::endgroup::'
  if ((rc != 0)); then
    echo "::error file=$(property "${path}")::test failed with exit code ${rc}"
    failed+=("${path}")
  fi
done
if ((${#failed[@]} > 0)); then
  printf 'failed tests:\n' >&2
  printf '  %s\n' "${failed[@]}" >&2
  exit 1
fi
