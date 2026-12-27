# Skill check for GitHub Actions

Checks the agent skills and rules in a pull request for unsafe commands, leaked keys, hidden instructions and endless retries. Free, with no account or secret.

## Use it

```yaml
# .github/workflows/skills.yml
name: Skill check
on: pull_request

permissions:
  contents: read
  pull-requests: write   # only for the comment

jobs:
  skills:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: ModelBound/skill-check-action@v1
```

The job fails when a changed file has an unsafe instruction. Problems are marked on the line, and listed in the job summary and a comment. On pull requests from forks GitHub doesn't allow the comment, so look in the job summary.

It reads `SKILL.md`, `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, and files in `.cursor/rules`, `.claude/skills`, `.kiro/skills`, `.github/skills` and `.modelbound`.

## Settings

| Input | Default | What it does |
|---|---|---|
| `strict` | `false` | Fail on warnings too. |
| `skills-glob` | see `action.yml` | Which files to check. |
| `comment` | `true` | Post the result on the pull request. |
| `cli-version` | `latest` | Which `modelbound` version to run. |
| `scan-all-on-main` | `false` | On a push to main with no changed skills, check them all. |

## With the ModelBound platform

`mode: trust`, `optimize` or `full` also use the hosted [ModelBound platform](https://modelbound.co/platform), a separate paid product. They need a `MODELBOUND_API_KEY` secret passed under `env`.

**Changed in 1.2:** `mode` used to be `full` when you left it out, which needs a key. It is now `check`. To keep the platform report, set `mode: full`.

## License

MIT
