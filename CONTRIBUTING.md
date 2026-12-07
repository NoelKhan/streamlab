# Contributing to streamlab

Thanks for your interest! streamlab is a local-first video platform: VOD with an adaptive HLS ladder, and live streaming from OBS. Issues, ideas and pull
requests are all welcome, from first-time contributors too.

## Getting started

You need: Docker, ffmpeg, Node and the toolchains listed in the README.

```bash
make services-up            # postgres, seaweedfs, mediamtx (Docker)
make up                     # api, worker, web
```

## Checks

CI runs locally, so you get the same results on your machine as the maintainer:

```bash
make ci-fast                # quick: static checks and unit tests
make ci                     # full local CI: services, contract tests, Playwright e2e, live smoke
```

Please run the quick checks before opening a pull request, and add or update
tests for any behaviour you change.

## Good places to start

- items on the README's Roadmap
- player and studio UI polish
- more observability panels
- docs for running it on a small home server

Issues labelled `good first issue` or `help wanted` are a good way in. If you
plan something bigger, open an issue first so we can agree on the approach.

## Pull requests

- Keep each pull request to one change, with a short description of what and why.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/),
  e.g. `feat: add fountain sides parser` or `fix: handle empty transcripts`.
- Test media is generated with ffmpeg and never committed. Keep secrets out of the repo; local defaults are for local use only.

How changes land: this repository is published from the maintainer's main
workspace. Accepted pull requests are applied there with your authorship kept,
then synced back here, so your PR may be closed as "merged upstream" instead of
merged with the button. Your commits and credit stay intact.

## Code of conduct

Be kind and constructive. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
