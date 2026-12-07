#!/usr/bin/env bash
set -euo pipefail

: "${BLOG_REMOTE:?Set BLOG_REMOTE}"
: "${BLOG_SITE_URL:?Set BLOG_SITE_URL}"
: "${GITHUB_SHA:?Missing source commit}"
: "${BLOG_SSH_KEY:?Set BLOG_SSH_KEY}"
: "${BLOG_SSH_KNOWN_HOSTS:?Set BLOG_SSH_KNOWN_HOSTS}"

dist=$(cd "${1:-src/.vuepress/dist}" && pwd -P)
test -s "$dist/index.html"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
umask 077
printf '%s\n' "$BLOG_SSH_KEY" > "$tmp/key"
printf '%s\n' "$BLOG_SSH_KNOWN_HOSTS" > "$tmp/known_hosts"
export GIT_SSH_COMMAND="ssh -i '$tmp/key' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='$tmp/known_hosts' -o ConnectTimeout=15"
unset BLOG_SSH_KEY BLOG_SSH_KNOWN_HOSTS

if [[ $(git ls-remote origin refs/heads/main | cut -f1) != "$GITHUB_SHA" ]]; then
  printf '%s\n' 'Deployment skipped: main no longer points at this run.'
  exit 0
fi

printf '%s\n' "$GITHUB_SHA" > "$dist/deployment-version.txt"
git init --bare -q "$tmp/publish.git"
publish=(git --git-dir="$tmp/publish.git" --work-tree="$dist")
"${publish[@]}" fetch --no-tags "$BLOG_REMOTE" refs/heads/main:refs/remotes/blog/main
"${publish[@]}" symbolic-ref HEAD refs/heads/publish
"${publish[@]}" update-ref refs/heads/publish refs/remotes/blog/main
"${publish[@]}" read-tree HEAD
(cd "$dist" && "${publish[@]}" add -A -- .)
if ! "${publish[@]}" diff --cached --quiet; then
  "${publish[@]}" -c user.name='ByteLighting CI' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -qm "Deploy $GITHUB_SHA"
  "${publish[@]}" push "$BLOG_REMOTE" refs/heads/publish:refs/heads/main
fi

for attempt in {1..12}; do
  if marker=$(curl -fsS --max-time 15 "${BLOG_SITE_URL%/}/deployment-version.txt?revision=$GITHUB_SHA") &&
     [[ "$marker" == "$GITHUB_SHA" ]] &&
     curl -fsS --max-time 15 -o /dev/null "${BLOG_SITE_URL%/}/"; then
    printf 'Verified public deployment: %s\n' "$GITHUB_SHA"
    exit 0
  fi
  sleep 5
done
printf '%s\n' 'Git push completed, but the expected revision was not confirmed on the public site.' >&2
exit 1
