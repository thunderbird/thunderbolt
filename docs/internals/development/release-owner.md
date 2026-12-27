# Release owner

One engineer owns releases for a two-week cycle. The role is small on purpose: run the Monday release, make sure red CI has someone on it, and hand over. How releases are built is in [RELEASE.md](../../../RELEASE.md); this page is who does what, and when.

## Rotation

- One engineer per two-week cycle, starting on a Monday. Swap cycles by agreement.
- The next person in the rotation is the backup for the current cycle.

The current rotation is kept in the team's internal planning docs, not in this repository.

Each owner needs permission to run `release.yml` (including any approval the `thunderbolt_release` environment asks for) and Render access to roll back production.

## Checklist

Today, production web deploys straight from `main`, so the Monday release covers the installed software: desktop, the CLI, TestFlight and the Play internal track.

**Monday**

1. Check that last night's nightly passed and that no `CI failing:` issue in Linear points at a real bug. If something blocks the release, skip the week (step 6).
2. Run `gh workflow run release.yml` from `main` (see [Publishing a Release](../../../RELEASE.md#publishing-a-release)).
3. Read the open red-team findings in the release run summary. A critical or unrated one stops the release.
4. When it finishes, check that the GitHub release is marked Latest with its desktop and CLI assets, edit the generated notes by hand, and check that an installed stable desktop app offers the update.
5. Post in the team channel that the release went out, with a link to its notes.

**All cycle**

6. Make sure every open `CI failing:` issue in Linear has someone on it. If something blocks a release, skip the week or postpone it, and say so in the team channel.
7. At the end of the cycle, hand over to the next owner: open incidents, anything skipped or postponed, and anything unusual about the last release.

**Once production deploys from a `release` branch** ([THU-1129](https://linear.app/mozilla-thunderbolt/issue/THU-1129)), the checklist becomes:

- Thursday: post the release PR and its preview link in the team channel, so everyone can test the candidate.
- Monday: read the comments on the release PR, check the candidate preview, edit the release notes, then merge it. The same Monday, publish the desktop build of `release` as stable and tag it.
- Make sure every red CI alert has someone on it.
- If something blocks, skip the week or postpone the stable, and say so in the handover.

From then on, testing the release candidate is everyone's job from Thursday until Monday's release, not only the owner's. Spend some time on it Thursday or Friday, and report anything you find as a comment on the release PR.

## Migration rule: expand, then contract

Every schema change must work with the previous release's code, so rolling back code never needs a database rollback.

- **Expand first:** add columns and tables in one release; start using them in the same or a later one.
- **Contract later:** remove a column or table only after a release that no longer uses it is out.
- **Before removing a column or field,** raise `MIN_APP_VERSION` above the last version that uses it. On mobile, that needs a store release first, so the store has a build that no longer depends on it.

This applies on top of the [two-PR rule for synced tables](../architecture/powersync-account-devices.md#pr-flow-for-adding-tables).

A new built-in that depends on new app code reaches older builds through sync as soon as a newer build runs, and web deploys from `main` ahead of the apps. Built-in skills are filtered automatically: a row with a reserved built-in id that is not in the build's `defaultSkills` is hidden everywhere and never edited or deleted (`selectListedSkillRows` in `src/defaults/skills.ts`). Other synced built-ins (tasks, models, agents) are not filtered yet, so flag any that depend on new app code in review.
