# Hosted Cozy Studio

Run your Studio as a Neon Function with the UI on Vercel, use it from any browser, and let your agents generate through MCP. Local mode is unaffected. The design is in [ADR 0023](adr/0023-hosted-studio-on-neon-and-vercel.md).

Hosted Studio is for one owner. Google Nano Banana is the default generation provider; ChatGPT remains available.

## What you need

- A Neon account with the `neon` CLI signed in, and a Vercel account with the `vercel` CLI signed in.
- A local Studio where you have already signed in to ChatGPT (its sign-in is copied, not repeated from the server).

## 1. Create the Neon project

```bash
neon projects create --name cozy-studio --region-id aws-eu-central-1
neon link --project-id <project-id>
neon neon-auth enable --branch main
```

## 2. Write `.env.hosted`

`.env.hosted` is ignored by git. Never commit it.

```bash
STUDIO_OWNER_EMAIL=you@example.com
STUDIO_PUBLIC_ORIGIN=https://<your-project>.vercel.app
STUDIO_SESSION_SECRET=<openssl rand -base64 48>
STUDIO_SECRET_KEY=<openssl rand -base64 32>
STUDIO_SWEEP_SECRET=<openssl rand -hex 24>
```

`STUDIO_SECRET_KEY` encrypts your provider sign-in. If you lose it, import the sign-in again.

## 3. Deploy the backend

```bash
neon deploy --env .env.hosted
```

This creates the `studio` function, the `studio-library` bucket and the `sweep` trigger from [neon.ts](../neon.ts). Note the function URL it prints.

## 4. Deploy the UI

1. In [vercel.json](../vercel.json), point the `/api`, `/library`, `/mcp` and `/neon-auth` rewrites at your function URL.
2. Allow your Vercel domain in Neon Auth: `neon neon-auth domain add https://<your-project>.vercel.app`.
3. Build locally and upload only the build output, so no source or secrets leave your machine:

```bash
vercel link --project <your-project>
vercel build --prod
vercel deploy --prebuilt --prod
```

If Vercel gives production a different domain than you expected, update `STUDIO_PUBLIC_ORIGIN` and the Neon Auth domain, then run `neon deploy --env .env.hosted` again.

## 5. Copy your ChatGPT sign-in and create an agent token

```bash
export STUDIO_DATABASE_URL="$(neon cs main)"
bun --env-file=.env.hosted run hosted:admin import-chatgpt
bun --env-file=.env.hosted run hosted:admin token create "Claude Code"
```

The token is shown once. `hosted:admin token list` and `hosted:admin token revoke <id>` manage tokens.

`import-chatgpt` gives hosted Studio the same ChatGPT session as local Studio. A ChatGPT refresh token works once, so when one side refreshes, the other is signed out. To keep both signed in, skip the import and sign in to ChatGPT in hosted Studio's Settings instead, which gives it its own session. Hosted instances take turns to refresh that session, and a token ChatGPT revokes early is refreshed and the request sent again, so you only sign in again when ChatGPT rejects the refresh token itself.

## 6. Sign in and connect agents

Open your Vercel URL, enter `STUDIO_OWNER_EMAIL` and the code Neon Auth emails you. Other accounts can sign in to Neon Auth but get no access to Studio.

Set **Agent access (MCP)** in Settings > Advanced & maintenance: **Organize** lets agents tag and file images, **Full control** also lets them generate. Then connect an agent:

```bash
claude mcp add --transport http cozy-studio https://<your-project>.vercel.app/mcp \
  --header "Authorization: Bearer <agent token>"
```

Agents use the same tools as local MCP, except local file imports, first-run onboarding and app updates. Image rows carry signed `thumbnailUrl` and `publicUrl` links valid for 24 hours, so an agent can download them without the token. `studio_guide` serves the agent guide, and its `hosted` topic lists these differences.

## Style packs from another source

Settings → Styles & workflows installs packs from the public `gvastethecreator/cozy-styles` releases. To install from a different source, such as a private pack hub, add its settings to `.env.hosted` and deploy again:

```bash
STUDIO_EXTENSION_REMOTE_SOURCES=<owner/repo>
STUDIO_GITHUB_API_BASE=<the source's GitHub-compatible API URL>
COZY_STYLES_GITHUB_TOKEN=<the source's token or password>
```

These settings replace the public source. Packs already installed stay installed when you change or remove them, but Studio can only update a pack from the source it is set to.

Each instance keeps only pack manifests on its disk. The other pack files download the first time they are read, and their images count toward the same local budget as other images.

## Limits

- Routes that act on the host (updates, onboarding, Codex app-server, output sources, Output Folders, maintenance and duplicate review, local style installs, reset) and the sprite atlas and animation workflows are not available.
- Library archive export and import are not available: an archive can hold more images than an instance keeps on disk.
- The first time an instance reads an image, it downloads it from object storage.
- A style pack installed or removed on one instance reaches the others the next time they list style packs. Reload Studio to see it.
- If an instance stops mid-job, the sweeper (every 15 minutes) adopts the job. A ChatGPT job that had already been submitted moves to review instead of being sent twice.
- ChatGPT sign-in endpoints are not a documented API, and hosted requests come from Neon's network.
