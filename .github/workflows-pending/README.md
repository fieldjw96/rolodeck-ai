# Workflows a cloud Run could not install itself

A workflow file in this directory is finished and is meant to live at
`.github/workflows/<name>`. It is parked here for one reason, and it is not a design choice.

GitHub refuses a push from a GitHub App installation token that creates or changes any file
under `.github/workflows/` unless the installation holds the `workflows` permission, and the
Claude GitHub App's token on this repository does not:

```
! [remote rejected] ticket/527 -> ticket/527 (refusing to allow a GitHub App to create or
  update workflow `.github/workflows/cloud-foreman-fix.yml` without `workflows` permission)
```

So a cloud Run — which pushes as that App, deliberately, so its commits start CI — can write
everything a workflow needs and not the workflow. The laptop Foreman pushes as Jack and has no
such limit, which is why every other workflow here arrived that way.

**To install one of these**, from a checkout that can push workflow files:

```
git mv .github/workflows-pending/<name> .github/workflows/<name>
```

and commit. Nothing else changes: the shape test in `scripts/` already reads whichever of the
two paths the file is at, and asserts the two agree when both exist, so the test becomes a gate
on the real workflow the moment it moves.
