# Contributing

Thank you for helping. Bug reports, small fixes and documentation are all welcome.

## Before you start

- For a bug, open an issue with what you did, what you expected and what happened. Remove names, tokens and company data from logs and screenshots.
- For a feature, open an issue first, so we agree on the scope before you write code.
- For a security problem, follow [SECURITY.md](SECURITY.md). Do not open a public issue.

## Set up

Follow the [installation guide](docs/getting-started/installation.md). Then read [AGENTS.md](AGENTS.md): it holds the project map, commands and rules for people and AI tools. Each service has its own `AGENTS.md`.

## Rules that matter most

- **Local AI only.** No calls to cloud models and no cloud keys.
- **Real data or an honest "unavailable".** No sample users, tickets or scores in the running app.
- **No silent failures.** Report errors; do not swallow them.
- **Small changes.** One topic for each pull request, without unrelated clean-up.

## Pull requests

1. Branch from `main`, for example `fix/upload-error` or `feat/person-page`.
2. Add tests for the behaviour you changed, and run the tests of each service you touched.
3. Include a `Scope:` line with the paths you changed. CI checks it.
4. Keep it under 500 changed lines and 25 files. Split larger work.

By contributing, you agree that your work is released under the [MIT License](LICENSE).
