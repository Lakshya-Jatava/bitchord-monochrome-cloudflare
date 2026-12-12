# BitChord Monochrome Add-on — Cloudflare Workers edition

This is a Cloudflare Workers adaptation of the supplied BitChord Monochrome add-on source. It keeps the manifest, Monochrome search, HiFi fallback, stream lookup, quality choices, and track mapping, while replacing the Fastify/Node server entry point with the Workers Fetch API.

## Deploy (beginner-friendly)

1. Install Node.js 20 or newer from https://nodejs.org/ (the LTS version is fine).
2. Extract this ZIP to a folder, open that folder in File Explorer.
3. Click the folder address bar, type `cmd`, and press Enter.
4. In the terminal, run:

   ```powershell
   npm install
   npx wrangler login
   ```

5. A browser window opens. Sign in to Cloudflare and approve Wrangler.
6. Back in the terminal, deploy:

   ```powershell
   npm run deploy
   ```

7. Wrangler prints a URL similar to `https://bitchord-monochrome-addon.<your-subdomain>.workers.dev`. Copy that full URL.
8. Check the manifest by opening `https://YOUR-WORKER-URL/manifest.json` in a browser. You should see JSON containing `com.bitchord.addon.monochrome`.
9. In BitChord, add the add-on using the Worker base URL (the URL ending in `.workers.dev`), not the `/manifest.json` path unless BitChord specifically asks for a manifest URL.

## Endpoints

- `/` and `/health` — health check
- `/manifest.json` — add-on manifest
- `/search?q=track name` — search
- `/stream/:id?quality=LOSSLESS` — stream resolution

## Notes

- This project does not need a VPS or an always-running computer; Cloudflare runs the Worker.
- The add-on depends on third-party Monochrome/HiFi upstream services. Their availability, catalogue, and stream URLs are outside this project's control.
- The in-memory search cache and instance health blacklist are best-effort per Worker isolate, not durable storage.
- This Worker version uses the fallback instance list in `src/config.ts`; the original Node environment variable `HIFI_API_INSTANCES` is not used here.
- A successful `/` health check is not the add-on manifest. BitChord should use `/manifest.json` as the manifest endpoint internally.
