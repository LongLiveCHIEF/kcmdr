# Website

This website is built using [Docusaurus 3](https://docusaurus.io/), a modern static website generator.

### Installation

From the workspace root:

```
$ pnpm install
```

### Local Development

```
$ pnpm nx run site:start
```

This command starts a local development server and opens up a browser window. Most changes are reflected live without having to restart the server.

### Build

```
$ pnpm nx run site:build
```

This command generates static content into the `dist` directory and can be served using any static contents hosting service.

The build is for the site root (`/`) unless `SITE_URL` and `SITE_BASE_URL` say otherwise, for example:

```
$ SITE_URL=https://<owner>.github.io SITE_BASE_URL=/<repo>/ pnpm nx run site:build
```

### Deployment

The [Deploy docs to GitHub Pages](../../.github/workflows/deploy-docs.yml) workflow builds the site and deploys it to the repository's own GitHub Pages site. It runs on pushes to `main` that change `packages/site/**`, and can be started by hand from the Actions tab. It needs no secrets: it uses the workflow's `GITHUB_TOKEN`, and reads the site URL and base path from the repository's Pages settings.

To publish the docs from a fork:

1. In the fork's **Actions** tab, enable workflows (GitHub disables them on new forks).
2. In **Settings > Pages > Build and deployment**, set **Source** to **GitHub Actions**.
3. Run **Deploy docs to GitHub Pages** from the Actions tab, or push a change under `packages/site/` to `main`.

The site is then published at `https://<owner>.github.io/<repo>/`. To use a custom domain, set it in **Settings > Pages**; a `CNAME` file in the site has no effect with GitHub Actions deployments.
