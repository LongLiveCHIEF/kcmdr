# Contributing and Developer Docs

- [Local Dev Setup](#local-dev-setup)
  - [Pre-requisites](#pre-requisites)
  - [Development Setup](#development-setup)
  - [Overview](#overview)
    - [Mise](#mise)
    - [Nx](#nx)
- [Development Tasks](#development-tasks)
  - [Run the configurator](#run-the-configurator)
  - [Run the tests](#run-the-tests)
  - [Check your changes before opening a PR](#check-your-changes-before-opening-a-pr)
  - [Build](#build)
  - [Work on the docs site](#work-on-the-docs-site)
  - [Try the `ratos` command](#try-the-ratos-command)
  - [See how tasks fit together with `nx graph`](#see-how-tasks-fit-together-with-nx-graph)

## Local Dev Setup

### Pre-requisites

1. Docker for executing e2e tests and running the virtual klipper printer (optionally you can just use a real klipper host/printer)
2. Git
3. [Install mise](https://mise.jdx.dev/getting-started.html#installing-mise-cli)(see [Overview](#overview))
4. (optional) [Activate mise][mise-activate] for autoloading of tools and environment vars

### Development Setup

1. Fork/clone this repo onto your development machine
1. Run `mise install` (if you don't have mise activated)

### Overview

#### Mise
We use [mise](https://mise.jdx.com) to help you configure your local tools and environment regardless
of the OS you choose to develop with.

Mise will help you setup the right version of python, node, pnpm, and it will automatically update the
virtual test infrastructure using git submodules.

We have several mise tasks, although you can do just about everything you need using the `nx` tasks once
you've installed node packages the project depends on.

#### Nx

We use [Nx][] as the primary dependency and build/dev task orchestration tool. See
[Development Tasks](#development-tasks) for the tasks you'll use most.

## Development Tasks

Run these from the root of the repo. A task is always `<project>:<task>`, and there are three projects:

| Project | Folder | What it is |
| --- | --- | --- |
| `ratos-configurator` | `packages/configurator` | The web app and its server |
| `ratos-cli` | `packages/cli` | The `ratos` command and the updater |
| `site` | `packages/site` | The documentation website |

To list every task a project has, run `pnpm nx show project ratos-configurator`.

### Run the configurator

The development server runs at <http://127.0.0.1:3000/ratos> and reloads when you change the code. Pick the
printer you want to run it against:

| Command | Printer | Use it to test |
| --- | --- | --- |
| `pnpm nx run ratos-configurator:dev` | Mock printer, already configured, with two boards attached and updates available | The System Status page and the update process |
| `pnpm nx run ratos-configurator:dev:blank` | Mock printer that has never been set up, with no boards | What new users see, and the setup wizard |
| `pnpm nx run ratos-configurator:dev:printer` | The Moonraker and folders in your `.env.local` | Anything that needs a real or virtual printer |

The first two need no setup. Updating, flashing, scheduled backups, and network and login changes are simulated
(the mock host's password is `raspberry`), and everything they save is deleted when you stop the server with
`Ctrl+C`, so each start is a clean one. Download a backup before you stop it if you want to restore it later.

They bring their own Moonraker on port 7125. If that port is in use, for example by the virtual klipper printer,
they stop with a message saying so.

For `dev:printer`, create `.env.local` first, as described in the
[configurator README](packages/configurator/README.md#installation).

### Run the tests

The configurator's tests read its configuration and Klipper's and Moonraker's source code, so they need a
`.env.local` and a checkout of both. The [configurator README](packages/configurator/README.md#installation)
explains how to set that up.

| Command | What it does |
| --- | --- |
| `pnpm nx run-many -t test` | Runs all tests |
| `pnpm nx run ratos-configurator:test` | Runs the configurator's tests |
| `pnpm nx run ratos-configurator:test system-status` | Runs only the test files with `system-status` in their path |
| `pnpm nx run ratos-configurator:test:nopp` | Skips the G-code processor tests, which are the slowest |
| `pnpm nx run ratos-configurator:test:dev` | Reruns tests as you change the code |
| `pnpm nx run ratos-configurator:test-ui` | Same, with the results in your browser |
| `pnpm nx run ratos-cli:test` | Runs the tests of the `ratos` command and the updater |

Nx shortens the output when several tasks run. Add `--output-style=static` to see all of it.

### Check your changes before opening a PR

This runs the same linting, type checks and tests as CI:

```bash
pnpm nx run-many -t lint typecheck test
```

To check only the projects your branch changes, and the projects that depend on them:

```bash
pnpm nx affected -t lint typecheck test --base=main
```

`pnpm nx run-many -t lint:fix` fixes the linting problems that can be fixed automatically.

If you changed a shell script, also check its syntax, as CI does:

```bash
packages/configurator/scripts/validate-bash-syntax.sh
```

### Build

| Command | What it does |
| --- | --- |
| `pnpm nx run-many -t build` | Builds all projects, each into its own `dist` folder |
| `pnpm nx run ratos-configurator:package` | Builds the configurator and the `ratos` command, and packs them into the release archives in `dist/release` |

Stop the development server before you build the configurator, because both write to `packages/configurator/dist`.

### Work on the docs site

`pnpm nx run site:start` runs the documentation website and reloads when you change a page. It uses port 3000, the
same as the configurator. To run both, give the site another port:

```bash
pnpm nx run site:start --port 3001
```

### Try the `ratos` command

Build it, then pass it any arguments after `--`:

```bash
pnpm nx run ratos-cli:build
pnpm nx run ratos-cli:cli -- --help
```

Most commands talk to the configurator, so they need the development server to be running.

### See how tasks fit together with `nx graph`

Some tasks run others first. `nx graph` shows which ones, in your browser:

```bash
pnpm nx graph
```

- **Projects** shows the projects, and which of them depend on each other.
- **Tasks** shows what runs before a task. Pick a task from the list, then click a project.

For example, this is the `package` task of `ratos-configurator`. The arrows point to the tasks that run before it,
the builds of the configurator and the CLI:

![The Tasks view of nx graph, with arrows from ratos-configurator:package to ratos-cli:build and ratos-configurator:build](.github/images/nx-graph-tasks.png)

The page updates as you change the code. Press `Ctrl+C` in the terminal to stop it. If no browser opens, for
example over SSH, go to the address shown in the terminal.

[mise-activate]: https://mise.jdx.dev/getting-started.html#activate-mise
[Nx]: https://nx.dev
