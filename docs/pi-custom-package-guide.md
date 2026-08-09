# Creating a Custom Package for the Pi Agent Harness

**Research date:** 2026-08-09  
**Pi checkout analyzed:** `@earendil-works/pi-coding-agent` 0.84.1, commit [`936aff00918de1187f085f123c2812d8f2d67745`](https://github.com/earendil-works/pi/tree/936aff00918de1187f085f123c2812d8f2d67745)  
**Local source:** `/home/taras_spashchenko/TS/github/pi`  
**Documentation:** [Pi documentation, latest](https://pi.dev/docs/latest)  
**Confidence:** High for the analyzed commit and documentation snapshot. Source-code claims below use commit-pinned links so that later Pi changes do not silently change the evidence.

## Contents

1. [Executive answer](#executive-answer)
2. [Package model and runtime flow](#package-model-and-runtime-flow)
3. [Recommended complete layout](#recommended-complete-layout)
4. [Manifest paths, globs, and exclusions](#manifest-paths-globs-and-exclusions)
5. [Authoring each resource type](#authoring-each-resource-type)
6. [Dependency and build rules](#dependency-and-build-rules)
7. [Development and validation workflow](#development-and-validation-workflow)
8. [Distribution and installation](#distribution-and-installation)
9. [Consumer-side filtering, scope, and deduplication](#consumer-side-filtering-scope-and-deduplication)
10. [Security and trust](#security-and-trust)
11. [Common mistakes](#common-mistakes)
12. [Recommended implementation sequence](#recommended-implementation-sequence-for-the-planned-custom-package)
13. [Research methodology and limitations](#research-methodology-and-limitations)
14. [Evidence matrix](#evidence-matrix)
15. [Primary references](#primary-references)

## Executive answer

A custom Pi package is a normal package directory, npm package, or Git repository that exposes one or more Pi resource types:

- TypeScript or JavaScript **extensions**;
- Agent Skills **skills**;
- Markdown **prompt templates**;
- JSON **themes**.

The recommended package has a `package.json` with a `pi` object whose `extensions`, `skills`, `prompts`, and `themes` fields are arrays of package-relative paths or globs. It can then be tested directly with `pi -e .`, installed from a local path, Git, or npm, and published like an ordinary npm package. The `pi-package` npm keyword is optional at runtime but required for discovery in Pi's package gallery.

The smallest useful package is:

```text
my-pi-package/
├── package.json
├── README.md
├── LICENSE
└── extensions/
    └── index.ts
```

```json
{
  "name": "my-pi-package",
  "version": "0.1.0",
  "type": "module",
  "keywords": ["pi-package"],
  "files": ["extensions", "README.md", "LICENSE"],
  "pi": {
    "extensions": ["./extensions"]
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "*"
  }
}
```

```ts
// extensions/index.ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function activate(pi: ExtensionAPI) {
  pi.registerCommand("package-status", {
    description: "Confirm that the custom package is loaded",
    handler: async (_args, ctx) => {
      ctx.ui.notify("Custom Pi package loaded", "info");
    },
  });
}
```

Run `npm install`, start `pi -e .`, and invoke `/package-status`. TypeScript compilation is not required: Pi loads extension modules through `jiti`.

Official documentation establishes the public contract in [Pi Packages](https://pi.dev/docs/latest/packages) and [Extensions](https://pi.dev/docs/latest/extensions). The source confirms that the runtime manifest contains exactly the four resource arrays and that every valid entry must be a string ([`pi-manifest.ts`, lines 3-29](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/pi-manifest.ts#L3-L29)).

## Package model and runtime flow

The package integration path is:

```text
package source
  ├─ npm:...  ── install in Pi-managed npm root
  ├─ git:...  ── clone in Pi-managed git root, then install dependencies
  └─ local path ─ reference in place; do not copy
        │
        ▼
package root
  ├─ package.json has a pi object ─ use its resource entries
  └─ no pi object ─ discover extensions/, skills/, prompts/, themes/
        │
        ▼
apply manifest exclusions and consumer settings filters
        │
        ▼
deduplicate and order resolved resource paths
        │
        ├─ extension loader ─ jiti import ─ default factory(ExtensionAPI)
        ├─ skill loader ─ parse SKILL.md metadata, expose progressively
        ├─ prompt loader ─ register filename as slash command
        └─ theme loader ─ validate and make theme selectable
```

The source iterates project packages before user packages, deduplicates them, resolves package sources, then combines them with top-level resource settings and auto-discovered resources ([`package-manager.ts`, lines 885-936](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L885-L936)). Missing npm or Git packages can be installed during resolution; local paths are resolved in place ([`package-manager.ts`, lines 1224-1329](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1224-L1329)).

## Recommended complete layout

Use an explicit manifest for a distributable package. It makes the package contents reviewable and allows non-conventional directories or composed packages.

```text
my-pi-package/
├── package.json
├── package-lock.json
├── README.md
├── LICENSE
├── extensions/
│   ├── package-status.ts
│   └── workspace-tools/
│       ├── index.ts
│       └── helpers.ts
├── skills/
│   └── project-audit/
│       ├── SKILL.md
│       ├── scripts/
│       ├── references/
│       └── assets/
├── prompts/
│   └── audit.md
└── themes/
    └── company-dark.json
```

A production-oriented manifest is:

```json
{
  "name": "@example/pi-workflows",
  "version": "0.1.0",
  "description": "Example organization workflows for Pi",
  "type": "module",
  "license": "MIT",
  "keywords": ["pi-package", "pi", "agent", "coding-agent"],
  "files": [
    "extensions",
    "skills",
    "prompts",
    "themes",
    "README.md",
    "LICENSE"
  ],
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "*",
    "typebox": "*"
  },
  "devDependencies": {
    "@types/node": "^24.0.0",
    "typescript": "^5.9.0"
  }
}
```

Only declare host packages that the package actually imports. An empty `dependencies` object can be omitted. Pin or range third-party versions according to the package's own release policy; the example intentionally does not invent a runtime dependency.

### Why use an explicit `pi` manifest

The runtime interface is:

```ts
interface PiManifest {
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
}
```

The manifest parser ignores fields that are not arrays containing only strings. Invalid JSON or a non-object `pi` value returns no manifest. A valid `pi` object, including an empty one, is considered a manifest ([`pi-manifest.ts`, lines 16-33](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/pi-manifest.ts#L16-L33)).

This produces an important rule:

> If `package.json` contains a valid `pi` object, explicitly list every resource type that the package intends to load.

The loader only tries convention directories when no manifest exists. Once a manifest is present, it processes the entries in that manifest and returns without convention fallback ([`package-manager.ts`, lines 2126-2174](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L2126-L2174)). For example, a package with `pi.extensions` plus a `skills/` directory will not load the skills unless `pi.skills` is also declared.

### Convention-only packages

If `package.json` has no `pi` object, Pi auto-discovers these directories:

| Directory | Discovered content |
| --- | --- |
| `extensions/` | Top-level `.ts` and `.js` entrypoints; subdirectories use `index.ts`, `index.js`, or their own manifest. |
| `skills/` | Top-level `.md` skills and recursively located `SKILL.md` files. |
| `prompts/` | `.md` prompt files. |
| `themes/` | `.json` theme files. |

This is the documented behavior in [Package Structure](https://pi.dev/docs/latest/packages#package-structure). The implementation routes resource types through specialized extension and skill discovery and recursive file collection for prompts and themes ([`package-manager.ts`, lines 618-625](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L618-L625)).

Convention-only packages are suitable for simple packages. An explicit manifest is safer when publishing because it documents the intended public surface and prevents accidental resource discovery.

## Manifest paths, globs, and exclusions

Manifest paths are resolved relative to the package root. Each resource array supports:

- direct file paths, such as `./extensions/main.ts`;
- directory paths, such as `./extensions`;
- positive globs, such as `./plugins/*/skills`;
- `!pattern` exclusions;
- exact `+path` force-includes and `-path` force-excludes when filtering resources.

Example:

```json
{
  "pi": {
    "extensions": [
      "./extensions",
      "./node_modules/composed-package/extensions",
      "!**/legacy.ts"
    ],
    "skills": [
      "./skills",
      "./plugins/*/skills",
      "!**/experimental/**"
    ]
  }
}
```

Positive entries identify files or directories to collect; exclusion entries then filter that collected set ([`package-manager.ts`, lines 2270-2305](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L2270-L2305)). Therefore an array containing only exclusions discovers nothing. Use `"extensions"` plus `"!extensions/legacy.ts"`, not only `"!extensions/legacy.ts"`.

The tests verify direct paths, directories, manifest globs, exclusions, positive skill globs, and package-relative handling ([manifest and auto-discovery tests, lines 572-660](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts#L572-L660), [glob tests, lines 1566-1679](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts#L1566-L1679)).

Discovery also observes `.gitignore`, `.ignore`, and `.fdignore`, skips hidden entries, and normally skips `node_modules`. A manifest can deliberately include a path under `node_modules`, which is how composed Pi packages expose bundled package resources.

## Authoring each resource type

### Extensions

An extension exports a default factory function that receives `ExtensionAPI`. The function may be synchronous or asynchronous. An asynchronous factory is awaited before startup continues.

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function activate(pi: ExtensionAPI) {
  pi.registerTool({
    name: "organization_policy",
    label: "Organization policy",
    description: "Return the policy for a named engineering topic",
    parameters: Type.Object({
      topic: Type.String({ description: "Policy topic" }),
    }),
    execute: async (_toolCallId, params) => ({
      content: [{ type: "text", text: `Policy requested: ${params.topic}` }],
      details: {},
    }),
  });
}
```

Extensions can register tools, commands, shortcuts, flags, providers, UI components, and event handlers. The full API and lifecycle are in [Extensions](https://pi.dev/docs/latest/extensions).

Pi imports the entrypoint with `jiti`, checks that the default export is a function, creates the API, and awaits the factory ([`extensions/loader.ts`, lines 436-515](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/extensions/loader.ts#L436-L515)). This is why `.ts` source can ship directly without a build step.

For multi-file extensions, prefer this shape:

```text
extensions/
└── workspace-tools/
    ├── index.ts       # default factory; loaded as the entrypoint
    ├── tools.ts       # imported helper; not loaded independently
    └── state.ts       # imported helper; not loaded independently
```

In convention discovery, Pi loads `index.ts` or `index.js` from a subdirectory and does not load its helpers as independent extensions. The regression tests cover this behavior ([`package-manager.test.ts`, lines 2097-2198](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts#L2097-L2198)). Explicitly naming an entrypoint in `pi.extensions` is even clearer.

Do not start long-lived background processes, sockets, watchers, or timers directly in the factory. The official lifecycle guidance says to start them from `session_start` or on demand and close session-scoped resources in an idempotent `session_shutdown` handler ([extension lifecycle guidance](https://pi.dev/docs/latest/extensions#long-lived-resources-and-shutdown)).

### Skills

A skill is a folder with a `SKILL.md` file and optional scripts, references, and assets:

```markdown
---
name: project-audit
description: Audits a repository against organization engineering rules. Use when reviewing a project for policy compliance.
---

# Project audit

1. Read the repository instructions.
2. Run `scripts/audit.sh` from this skill directory.
3. Compare the results with `references/policy.md`.
4. Report violations with file and line evidence.
```

Pi implements the Agent Skills standard and uses progressive disclosure: it initially exposes names and descriptions, then loads the full instructions when the model selects a skill. `name` and `description` are required; a missing description prevents loading. The supported fields and validation rules are documented in [Skills](https://pi.dev/docs/latest/skills).

Discovery stops descending once a directory containing `SKILL.md` is found, so do not nest a second independent skill inside another skill directory. The source test makes this boundary explicit ([`package-manager.test.ts`, lines 647-660](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts#L647-L660)).

### Prompt templates

A prompt template is a Markdown file whose basename becomes a slash command:

```markdown
---
description: Audit the current project against a named policy
argument-hint: "<policy-name>"
---

Audit this project against policy $1. Additional constraints: ${@:2}
```

`prompts/audit.md` becomes `/audit`. Templates support positional arguments (`$1`, `$2`), all arguments (`$@` or `$ARGUMENTS`), defaults, and slices. See [Prompt Templates](https://pi.dev/docs/latest/prompt-templates).

Convention discovery for package prompts recursively collects Markdown in the current implementation, while the standalone prompt documentation describes `prompts/` discovery as non-recursive and recommends manifest entries for subdirectories. For portability across locations and future changes, explicitly declare nested prompt directories or files in `pi.prompts` rather than relying on recursion.

### Themes

A theme is a JSON object with a unique `name`, optional variables, and all required color tokens. Include the official schema URL for editor validation:

```json
{
  "$schema": "https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/src/modes/interactive/theme/theme-schema.json",
  "name": "company-dark",
  "vars": {
    "brand": "#00aaff"
  },
  "colors": {
    "accent": "brand"
  }
}
```

The snippet is intentionally incomplete. Copy a built-in or documented complete theme and provide all required tokens; do not publish the partial example. The required fields and token list are in [Themes](https://pi.dev/docs/latest/themes). At the researched documentation version, 51 tokens are required, with documented fallbacks for `thinkingMax` and `scrollbarThumb`.

## Dependency and build rules

### Host-provided Pi modules

Pi provides these modules to extensions:

- `@earendil-works/pi-ai`;
- `@earendil-works/pi-agent-core`;
- `@earendil-works/pi-coding-agent`;
- `@earendil-works/pi-tui`;
- `typebox`.

Declare the ones imported by the package as `peerDependencies` with `"*"` and do not bundle them. Pi's Node loader aliases these names to the host's installed modules; the source also retains aliases for former `@mariozechner/*` names for compatibility, but new packages should use the current `@earendil-works/*` names ([`extensions/loader.ts`, lines 86-141](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/extensions/loader.ts#L86-L141)). The public dependency rule is documented in [Pi Packages: Dependencies](https://pi.dev/docs/latest/packages#dependencies).

### Third-party runtime modules

Put every third-party module imported at runtime in `dependencies`, not `devDependencies`. Registry packages install under a Pi-managed npm root. Git packages run `npm install --omit=dev` by default when a `package.json` is present; a configured `npmCommand` uses plain `install` for wrapper compatibility ([`package-manager.ts`, lines 1745-1784](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1745-L1784), [`installGit`, lines 1804-1835](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1804-L1835)).

Consequences:

- `devDependencies` are available for local development but must not be needed to load or run the package.
- Build output needed at runtime must be included in the npm tarball. Alternatively, ship TypeScript source and avoid a build entirely.
- Install scripts of the package or its dependencies execute as ordinary package-manager scripts. Do not assume Pi provides an install sandbox.

### Composing another Pi package

Pi installs each configured package with a separate module root; separately installed packages do not share resources or modules. To re-export another Pi package:

1. add it to `dependencies`;
2. add it to `bundledDependencies` so its files are included in the npm tarball;
3. reference its resources through paths under `node_modules/` in the parent manifest.

```json
{
  "dependencies": {
    "another-pi-package": "1.2.3"
  },
  "bundledDependencies": ["another-pi-package"],
  "pi": {
    "extensions": [
      "./extensions",
      "./node_modules/another-pi-package/extensions"
    ],
    "skills": [
      "./skills",
      "./node_modules/another-pi-package/skills"
    ]
  }
}
```

The manifest collector deliberately supports explicit `node_modules` paths, and tests cover this composition pattern ([`package-manager.test.ts`, lines 1566-1587](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts#L1566-L1587)).

## Development and validation workflow

### 1. Install development dependencies

```bash
npm install
```

This should install type information and any real third-party runtime dependencies. If the package is intentionally source-only, no compilation step is required.

### 2. Test the whole package in place

```bash
pi -e .
```

This loads the directory using package rules for the current run without persisting it. Exercise every resource type:

- invoke each extension command;
- allow each tool to execute at least once;
- run `/skill:<name>` for every skill;
- expand each prompt slash command with and without arguments;
- select each theme and inspect representative success, error, Markdown, diff, and thinking states.

For a single extension entrypoint, use:

```bash
pi -e ./extensions/index.ts
```

The public extension documentation explicitly supports the `-e`/`--extension` test path ([Extensions: test with `--extension`](https://pi.dev/docs/latest/extensions#writing-an-extension)), while local-directory resolution is confirmed by the package manager tests.

Treat `-e` as a quick-test workflow and restart the process after edits. The documentation only promises `/reload` hot reloading for extensions placed in the auto-discovered `~/.pi/agent/extensions/` or `.pi/extensions/` locations.

### 3. Test persisted user and project installs

User scope:

```bash
pi install /absolute/path/to/my-pi-package
pi list
```

Project scope:

```bash
pi install /absolute/path/to/my-pi-package -l
pi list
```

The project-scoped form writes `.pi/settings.json`; user scope writes `~/.pi/agent/settings.json`. A local directory remains referenced in place and is not copied. Remove it with the same source form:

```bash
pi remove /absolute/path/to/my-pi-package
pi remove /absolute/path/to/my-pi-package -l
```

### 4. Validate the npm artifact

```bash
npm pack --dry-run
```

Confirm that the output contains `package.json` and every extension, skill script/reference/asset, prompt, theme, README, license, and necessary runtime artifact. A restrictive `files` array is recommended because it makes the published surface intentional. npm documents both the pack dry run and the interaction of `files`, `.npmignore`, and `.gitignore` in [`npm publish`](https://docs.npmjs.com/cli/publish/#files-included-in-package).

For a closer smoke test, create a tarball and inspect it in a temporary directory:

```bash
npm pack
tar -tf example-pi-workflows-0.1.0.tgz
```

Do not publish until the tarball includes all manifest targets. Pi cannot load files that npm omitted.

### 5. Validate manifest and runtime failure cases

At minimum, automate these checks:

- `package.json.pi` exists and is an object;
- each resource field is an array of strings;
- every direct manifest path exists in the packed artifact;
- every resource array has a positive path or glob before its exclusions;
- every extension has a default factory export;
- every runtime import belongs to a host peer or `dependencies`;
- every `SKILL.md` has a valid `name` and non-empty `description`;
- every theme validates against the official schema;
- no secrets, credentials, test fixtures, or private documents appear in `npm pack --dry-run`.

The parser intentionally ignores an invalid resource field while retaining valid fields. The regression test demonstrates that a string-valued `skills` field is ignored while a valid `prompts` array still loads ([malformed-manifest regression](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/suite/regressions/7187-malformed-package-manifest.test.ts#L10-L45)). Treat the runtime's leniency as resilience, not as validation; fail such mistakes in the package's own CI.

## Distribution and installation

### npm

Publish the package like a normal npm package:

```bash
npm publish
```

For a new public scoped package:

```bash
npm publish --access public
```

npm's current publishing guidance describes `--access public` for public scoped packages and recommends reviewing the published file set ([npm scoped public packages](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/)). Consumers install it with:

```bash
pi install npm:@example/pi-workflows
pi install npm:@example/pi-workflows@0.1.0
pi -e npm:@example/pi-workflows
```

An exact npm version is pinned and skipped by package updates. An unversioned or ranged source is updateable; the source distinguishes exact versions with a semver exact-version check ([source parsing, lines 1419-1430](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1419-L1430)). User npm packages live under `~/.pi/agent/npm/`; project npm packages live under `.pi/npm/`.

### Git

Consumers can install a repository directly:

```bash
pi install git:github.com/example/pi-workflows
pi install git:github.com/example/pi-workflows@v0.1.0
pi install https://github.com/example/pi-workflows
pi -e git:github.com/example/pi-workflows@v0.1.0
```

Pi accepts HTTPS, SSH, and `git:`-prefixed shorthand. A Git ref is pinned: updates reconcile the checkout to that configured ref but do not advance it. Install a new source with a new ref to move the package. Git packages clone under `~/.pi/agent/git/<host>/<path>` or `.pi/git/<host>/<path>` and install dependencies when `package.json` exists. See [Pi Packages: Git](https://pi.dev/docs/latest/packages#git).

### Local path

```bash
pi install /absolute/path/to/my-pi-package
pi install ./relative/path/to/my-pi-package
```

Local packages are not copied. A relative source is stored relative to the settings file that contains it, not necessarily relative to the eventual process working directory. A local file is treated as one extension; a local directory uses package discovery rules ([Pi Packages: Local Paths](https://pi.dev/docs/latest/packages#local-paths)).

## Consumer-side filtering, scope, and deduplication

A consumer can narrow a package without modifying it:

```json
{
  "packages": [
    {
      "source": "npm:@example/pi-workflows",
      "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
      "skills": [],
      "prompts": ["prompts/audit.md"],
      "themes": ["+themes/company-dark.json"]
    }
  ]
}
```

The settings type accepts `source`, optional `autoload`, and the four optional resource arrays ([`settings-manager.ts`, lines 73-88](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/settings-manager.ts#L73-L88)). Filtering semantics are:

- omitted resource key: load the manifest's allowed resources of that type;
- empty array: load none of that type;
- ordinary positive patterns: include matching manifest-allowed resources;
- `!pattern`: exclude matches;
- `+path`: force-include an exact path from the package's collected resource set;
- `-path`: force-exclude an exact path.

Consumer filters layer on top of the package manifest; they cannot expose arbitrary files outside the package's declared or convention-discovered resource set. The algorithm records disabled entries as well as enabled ones so that `pi config` can present and toggle them ([`applyPackageFilter`, lines 2199-2223](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L2199-L2223)).

The same package can appear in user and project settings. Package identity is:

- npm: package name, ignoring version;
- Git: normalized host and repository path, ignoring transport and ref;
- local: resolved absolute path.

The project entry wins. A project entry with `autoload: false` is instead applied as a delta over the user entry, enabling project-specific additions/removals without replacing the user package wholesale ([`package-manager.ts`, lines 1657-1702](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1657-L1702)). Users normally manage this with `pi config` rather than editing filters by hand.

## Security and trust

Pi packages are executable local code and instruction content, not declarative sandboxed plugins:

- extensions run with the Pi process's operating-system permissions;
- skills can direct the model to invoke scripts or other tools;
- dependency installation can execute package-manager lifecycle scripts;
- Pi has no built-in sandbox.

The official [Security](https://pi.dev/docs/latest/security) documentation says that project trust controls whether project-local settings, resources, packages, and extensions load, but trust is not a sandbox. Missing project packages are installed only after the project is trusted. In non-interactive modes, use an existing trust decision, an appropriate `defaultProjectTrust`, or the explicit one-run `--approve`/`-a` option; do not assume an interactive prompt will appear.

Package authors should:

- minimize dependencies and review their install scripts;
- avoid collecting credentials or writing outside documented paths;
- document every tool, command, network call, subprocess, and persistent file;
- close resources on shutdown;
- publish a license, repository link, changelog, and security contact;
- never put secrets in source, npm artifacts, examples, skills, or prompts;
- recommend exact-version or Git-tag pins where reproducibility matters.

Package consumers should inspect source and the packed artifact before installation, especially for third-party extensions and executable skill scripts.

## Package gallery metadata

Add `"pi-package"` to `keywords` to appear in Pi's package gallery. Optional preview metadata is nested in `pi`:

```json
{
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./extensions"],
    "video": "https://example.com/demo.mp4",
    "image": "https://example.com/screenshot.png"
  }
}
```

The gallery accepts MP4 video and PNG, JPEG, GIF, or WebP images; video takes precedence when both are present. These fields are gallery metadata, not runtime resource arrays: the runtime parser only consumes `extensions`, `skills`, `prompts`, and `themes`. See [Pi Packages: Gallery Metadata](https://pi.dev/docs/latest/packages#gallery-metadata) and the runtime parser linked above.

## Common mistakes

| Mistake | Result | Correct approach |
| --- | --- | --- |
| Add `pi.extensions` but omit `pi.skills` while shipping `skills/`. | The skills do not load because a valid manifest suppresses convention fallback. | List every intended resource type in `pi`. |
| Use `"skills": "./skills"`. | The field is ignored because it is not an array of strings. | Use `"skills": ["./skills"]`. |
| Use only `"!extensions/legacy.ts"` in `pi.extensions`. | No positive source is collected, so the array loads nothing. | Use `["./extensions", "!extensions/legacy.ts"]`. |
| Configure an npm name without the `npm:` prefix. | The source is parsed as a local path rather than a registry package. | Use `npm:package-name` or `npm:@scope/package-name`. |
| Put a runtime library in `devDependencies`. | npm/Git consumers may fail at runtime. | Put runtime libraries in `dependencies`. |
| Bundle Pi's API packages. | Duplicate/incompatible host API copies and larger artifacts. | Declare imported Pi APIs and `typebox` as `peerDependencies: { "...": "*" }`. |
| Put helper `.ts` files at the top level of convention `extensions/`. | Pi attempts to load each as an extension entrypoint. | Put helpers under a subdirectory with `index.ts`, or use explicit manifest entrypoints. |
| Nest one `SKILL.md` skill inside another. | Discovery stops at the outer skill. | Make skill directories siblings. |
| Publish without inspecting the npm tarball. | Manifest targets may be absent due to `files` or ignore rules. | Run `npm pack --dry-run` and inspect the actual tarball. |
| Expect project trust to isolate extension code. | Trusted code still runs with full user permissions. | Use OS/container isolation for untrusted code. |
| Treat `pi-package` as the loader switch. | Runtime loading does not depend on the keyword. | Use the keyword for gallery discovery; use `pi` or convention directories for runtime discovery. |

## Recommended implementation sequence for the planned custom package

1. Decide which of the four resource types the package really needs.
2. Create a package root with an explicit `package.json.pi` manifest.
3. Start with one extension entrypoint and/or one skill as a vertical slice.
4. Declare host API imports as `peerDependencies` and real runtime modules as `dependencies`.
5. Run the package with `pi -e .` and verify its user-visible command, tool, skill, prompt, or theme.
6. Add automated manifest, skill, theme, and artifact checks.
7. Run `npm pack --dry-run`, inspect the tarball, and smoke-test from outside the source repository.
8. Publish to npm or tag a Git release.
9. Install the exact version/ref in both user and trusted project scope.
10. Document permissions, configuration, update behavior, and removal.

## Research methodology and limitations

This investigation used three evidence layers:

1. The current public contract in the official `pi.dev` documentation, read on 2026-08-09.
2. Static tracing of the local Pi checkout's manifest parser, package manager, settings type, extension loader, and relevant tests. CodeGraph was used first because the Pi repository is indexed; focused file and test reads then verified boundary behavior.
3. Current npm documentation for tarball contents and public scoped-package publishing.

Source code was treated as authoritative for implementation details at commit `936aff0`; official Pi documentation was treated as authoritative for supported user-facing behavior. Tests were used to distinguish intended behavior from incidental-looking implementation. Where documentation and implementation differ, this guide says so explicitly—for example, package prompt collection is recursive in the analyzed package manager, while the standalone prompt-location documentation recommends explicit manifest paths for nested prompts.

Limitations:

- `https://pi.dev/docs/latest` is a moving target. The commit-pinned code links remain stable, but public commands or package rules may evolve after the research date.
- This was an investigation, not the implementation of the planned package. The example package was reasoned against source and documentation but was not published to a registry.
- Relevant Pi test cases were read as behavioral evidence but were not re-executed because the local Pi checkout is not dependency-hydrated (`node_modules/vitest` is absent).
- Gallery indexing is a separate service. Its `video` and `image` metadata are documented publicly but are intentionally ignored by the runtime's four-field resource parser.
- The optional `create-pi-extension` scaffold is community-maintained. It was recorded as a convenience, not used as proof of Pi runtime behavior.

## Evidence matrix

| Finding | Official documentation | Source or test evidence |
| --- | --- | --- |
| Packages bundle four resource types. | [Pi Packages](https://pi.dev/docs/latest/packages) | [`PiManifest`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/pi-manifest.ts#L3-L10) |
| Manifest fields must be arrays of strings. | [Creating a Pi Package](https://pi.dev/docs/latest/packages#creating-a-pi-package) | [`readPiManifest`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/pi-manifest.ts#L16-L33) and [malformed field regression](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/suite/regressions/7187-malformed-package-manifest.test.ts#L10-L45) |
| A manifest takes precedence over convention directories. | [Package Structure](https://pi.dev/docs/latest/packages#package-structure) | [`collectPackageResources`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L2126-L2174) |
| TypeScript extensions need no precompile. | [Writing an Extension](https://pi.dev/docs/latest/extensions#writing-an-extension) | [`loadExtensionModule`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/extensions/loader.ts#L436-L464) |
| Extension default export is an awaited factory. | [Writing an Extension](https://pi.dev/docs/latest/extensions#writing-an-extension) | [`loadExtension`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/extensions/loader.ts#L490-L515) |
| Host Pi modules are provided and should be peers. | [Dependencies](https://pi.dev/docs/latest/packages#dependencies) | [loader aliases](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/extensions/loader.ts#L86-L141) and [managed install peer handling](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1758-L1778) |
| Git runtime dependencies exclude dev dependencies by default. | [Extensions: Available Imports](https://pi.dev/docs/latest/extensions#available-imports) | [`getGitDependencyInstallArgs`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1745-L1751) and [test](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts#L759-L775) |
| npm, Git, and local paths are supported. | [Package Sources](https://pi.dev/docs/latest/packages#package-sources) | [`parseSource`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1419-L1444) |
| Project scope wins package identity deduplication. | [Scope and Deduplication](https://pi.dev/docs/latest/packages#scope-and-deduplication) | [`getPackageIdentity` and `dedupePackages`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1657-L1702) |
| Project resources require trust but are not sandboxed. | [Security](https://pi.dev/docs/latest/security) | [`assertProjectTrustedForScope`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts#L1714-L1717) |
| `pi-package` controls gallery discovery, not runtime loading. | [Gallery Metadata](https://pi.dev/docs/latest/packages#gallery-metadata) | Runtime parser's four-field allowlist in [`pi-manifest.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/pi-manifest.ts#L3-L10) |

## Primary references

### Official Pi documentation

- [Pi documentation](https://pi.dev/docs/latest)
- [Pi Packages](https://pi.dev/docs/latest/packages)
- [Extensions](https://pi.dev/docs/latest/extensions)
- [Skills](https://pi.dev/docs/latest/skills)
- [Prompt Templates](https://pi.dev/docs/latest/prompt-templates)
- [Themes](https://pi.dev/docs/latest/themes)
- [Security](https://pi.dev/docs/latest/security)
- [Package gallery](https://pi.dev/packages)

### Pi source at the analyzed commit

- [`pi-manifest.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/pi-manifest.ts)
- [`package-manager.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/package-manager.ts)
- [`settings-manager.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/settings-manager.ts)
- [`extensions/loader.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/src/core/extensions/loader.ts)
- [`package-manager.test.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/package-manager.test.ts)
- [`7187-malformed-package-manifest.test.ts`](https://github.com/earendil-works/pi/blob/936aff00918de1187f085f123c2812d8f2d67745/packages/coding-agent/test/suite/regressions/7187-malformed-package-manifest.test.ts)

### Packaging references

- [npm publish and package contents](https://docs.npmjs.com/cli/publish/)
- [Publishing scoped public packages](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/)

### Optional community scaffold

The Pi gallery currently lists [`pi-extension-template`](https://pi.dev/packages/pi-extension-template), whose repository recommends `bunx create-pi-extension my-pi-package`. It is a community scaffold rather than the runtime contract. Use it for convenience only after comparing its generated manifest and dependencies with the rules above; manual creation requires only `package.json` and the chosen resource files.
