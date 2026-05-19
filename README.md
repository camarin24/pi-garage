# pi garage

Personal Pi extension collection.

This repo is where I keep small custom extensions for my own workflow.
No package publishing, no promises, just useful stuff that makes Pi nicer to use.

## What lives here

### `commit.ts`
Adds a `/commit` command that:

- reads staged git changes
- asks the current Pi model to generate a Conventional Commit message
- opens the result in Pi's multiline editor for review
- lets me cancel with `Esc`
- commits on submit
- falls back to staged summaries when the diff is too large
- restores the draft to the editor if `git commit` fails

## Usage

Put extensions in one of Pi's auto-loaded locations:

- `~/.pi/agent/extensions/`
- `.pi/extensions/`

Then reload Pi:

```text
/reload
```

For the commit helper:

```text
/commit
/commit include migration context
```

## Notes

- `/commit` uses **staged** changes only
- it requires interactive mode
- it uses the **currently selected Pi model** to generate the draft message

## Why this repo exists

Because sometimes the best feature is a weird little extension you made for yourself in 20 minutes.

## Maybe later

- more git helpers
- tiny workflow commands
- dumb experiments that become useful
- useful experiments that become dumb
