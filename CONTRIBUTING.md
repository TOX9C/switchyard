# Contributing to Switchyard

## Report a bug

Search the [issue tracker](https://github.com/TOX9C/switchyard/issues) for the
symptom first. If you open an issue, include your operating system, Node.js
version, Switchyard commit, and the steps to reproduce the problem. Describe
what you expected and what happened.

For routing problems, include the client protocol, provider, model, and HTTP
status. Replace real account names, prompts, and tool output with examples.
Never share credentials, sign-in URLs, raw logs, or the contents of `data/`.
For a security concern, ask the maintainer for a private contact channel
without disclosing the details in a public issue.

## Test a change

Use Node.js 24 or newer. In a fresh checkout, run `npm ci`. The test suite
runs without provider credentials.

Run a focused test as you work. For example, to check account selection, run

```sh
node --test test/routing/selector.test.ts
```

Before you open a pull request, run these checks at the repository root.

```sh
npm run build:ui
npm run typecheck
npm test
```

## Open a pull request

Target `main`. Explain the problem, the behavior that changed, and how you
verified it. Include a regression test for a bug fix. For dashboard changes,
show the affected view with synthetic data. If you adapt upstream code,
identify the source revision and preserve its license notices.
