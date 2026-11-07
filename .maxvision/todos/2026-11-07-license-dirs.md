# mvskills: license directories off for 3 sources (blocks a distributed build)

Found 2026-11-07 by the Task 6 review (mvdesign feat/mxv-mvskills), on mvskills main 2195d11.

- `runtime/licenses/dimillian__skills` and `runtime/licenses/nutlope__hallmark` are lower case in git, while
  `source.repo` is `Dimillian/Skills` and `Nutlope/hallmark`. Likely cause: a case-only rename on NTFS, which
  git does not record. A case-sensitive build filter (Linux) would not find these two LICENSE files.
- `Graphify-Labs/graphify` (Apache-2.0, 1 skill) has no file in `runtime/licenses/`, so a distributed build
  could not ship its LICENSE.

Not needed for internal use (MVDesign server, Claude Code). Needed before the desktop build embeds skills.

Proposal: in mvskills, `git mv` each license dir through a temporary name to the `full_name` spelling; check
why graphify's root license was not found (license file name or location) and extend the root listing match;
add a test that every MIT/Apache-2.0 source has a licenses dir with the exact `source.repo` spelling.
