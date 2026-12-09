#!/usr/bin/env bash
# Decide what the release workflow should do. Run from a full clone of master.
#
#   scripts/release-plan.sh <bump>     bump = patch | minor | major | X.Y.Z
#
# Prints three lines for $GITHUB_OUTPUT:
#   mode=release   version=<next>    ref=<HEAD sha>     bump, commit, tag, publish
#   mode=resume    version=<current> ref=<tag commit>   tag exists, GitHub release
#                                                       missing or incomplete: publish only
# Exits non-zero when the next version's tag already exists, or when the
# current version's tag is not a release commit for that version.
# Needs git, node and gh (GH_TOKEN set); does not change the checkout.
set -euo pipefail

bump=${1:?usage: release-plan.sh patch|minor|major|X.Y.Z}
cur=$(node scripts/bump-version.mjs --current)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if tag_sha=$(git rev-parse -q --verify "refs/tags/v$cur^{commit}"); then
  # Bundles expected = skill folders in the tagged tree, not the current checkout.
  skills=$(git ls-tree -d --name-only "$tag_sha" skills/ | wc -l | tr -d ' ')
  if assets=$(gh release view "v$cur" --json assets \
      --jq '[.assets[].name | select(endswith(".skill"))] | length' 2>"$work/gh.err"); then
    :
  elif grep -q 'release not found' "$work/gh.err"; then
    assets=0
  else
    echo "::error::could not read GitHub release v$cur: $(cat "$work/gh.err")" >&2
    exit 1
  fi
  if [ "$assets" -lt "$skills" ]; then
    subject=$(git show -s --format=%s "$tag_sha")
    tagged=$(git show "$tag_sha:package.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')
    if [ "$subject" != "release: v$cur" ] || [ "$tagged" != "$cur" ]; then
      echo "::error::tag v$cur points to $tag_sha (\"$subject\", version $tagged), not the release commit for v$cur" >&2
      exit 1
    fi
    echo "resuming v$cur: tag exists, release has $assets of $skills bundles; bump input ignored" >&2
    printf 'mode=resume\nversion=%s\nref=%s\n' "$cur" "$tag_sha"
    exit 0
  fi
fi

git archive HEAD package.json .version-bump.json $(node -p 'require("./.version-bump.json").files.map(f=>f.path).join(" ")') scripts/bump-version.mjs | tar -x -C "$work"
next=$(cd "$work" && node scripts/bump-version.mjs "$bump" >/dev/null && node scripts/bump-version.mjs --current)
if git rev-parse -q --verify "refs/tags/v$next" >/dev/null; then
  echo "::error::tag v$next already exists and master is not at its release commit" >&2
  exit 1
fi
printf 'mode=release\nversion=%s\nref=%s\n' "$next" "$(git rev-parse HEAD)"
