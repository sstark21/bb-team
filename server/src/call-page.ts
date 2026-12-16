// The page of one LiveKit call. It runs on the room's origin, so it works both in
// an iframe on the «Команда» page and in a browser tab. Everything it needs comes
// in the URL fragment (never sent to a server): the LiveKit URL and the member's
// token. The page itself holds no secrets and needs no member token.
//
// Its script (call-client.ts + livekit-client) is bundled here at startup and
// served from /api/call/page.js: no CDN, and the CSP lets the page run only its
// own script and talk only to the room and to the LiveKit server.
import { join } from "node:path";

const html = `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Созвон</title>
<link rel="stylesheet" href="/api/call/page.css">
<link rel="icon" href="data:,">
<header>
  <button type="button" id="mic">🎙 Микрофон</button>
  <button type="button" id="cam">📷 Камера</button>
  <button type="button" id="audio" hidden>🔊 Включить звук</button>
  <button type="button" id="leave">Выйти</button>
  <button type="button" id="again" hidden>Войти снова</button>
</header>
<div id="note">Подключаюсь…</div>
<main>
  <div id="tiles"></div>
  <aside><h2>В звонке</h2><ul id="people"></ul></aside>
</main>
<div id="sounds" hidden></div>
<script src="/api/call/page.js"></script>
</html>
`;

const css = `html, body { height: 100%; margin: 0; }
body { background: #111; color: #ddd; font: 14px system-ui, sans-serif; display: flex; flex-direction: column; }
header { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #333; }
button { background: #2a2a2a; color: #eee; border: 1px solid #444; border-radius: 6px; padding: 6px 10px; font: inherit; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
button[aria-pressed="true"] { background: #1d4d2b; border-color: #2f7a45; }
#leave { margin-left: auto; background: #5a1f1f; border-color: #8a3030; }
#note { padding: 8px 12px; color: #f0c674; }
#note[hidden] { display: none; }
main { flex: 1; min-height: 0; display: flex; }
#tiles { flex: 1; display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); align-content: start; gap: 8px; padding: 12px; overflow: auto; }
.tile { position: relative; aspect-ratio: 16 / 9; background: #1c1c1c; border: 2px solid transparent; border-radius: 8px; overflow: hidden; display: flex; align-items: center; justify-content: center; }
.tile.speaking { border-color: #3fb950; }
.tile video { width: 100%; height: 100%; object-fit: cover; display: none; }
.tile.has-video video { display: block; }
.tile .label { position: absolute; left: 8px; bottom: 6px; background: rgba(0,0,0,.6); padding: 2px 6px; border-radius: 4px; }
.tile:not(.has-video) .label { position: static; font-size: 16px; background: none; }
aside { width: 200px; border-left: 1px solid #333; padding: 0 12px; overflow: auto; }
aside h2 { font-size: 13px; font-weight: 600; color: #999; }
aside ul { list-style: none; margin: 0; padding: 0; }
aside li { padding: 3px 0; }
aside li.speaking { color: #3fb950; }
@media (max-width: 600px) { aside { display: none; } }
`;

let bundle: Promise<string> | null = null;
/** The page script with livekit-client, built once per process (Bun's bundler, in memory). */
export function callScript(): Promise<string> {
  bundle ??= (async () => {
    const out = await Bun.build({ entrypoints: [join(import.meta.dir, "call-client.ts")], target: "browser", minify: true, format: "iife" });
    if (!out.success || !out.outputs[0]) throw new Error(`call page build failed: ${out.logs.map(String).join("; ")}`);
    return out.outputs[0].text();
  })();
  bundle.catch(() => (bundle = null)); // a failed build is retried on the next request
  return bundle;
}

const common = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/**
 * Who may show the page in a frame: the bb app shows plugin pages on the address of its own
 * server, by default http://127.0.0.1:38886, so loopback on any port. A member whose bb app
 * talks to a bb server elsewhere needs that origin in TEAM_CALL_FRAME_ANCESTORS.
 */
export const LOOPBACK_ANCESTORS = ["http://127.0.0.1:*", "http://localhost:*"]; // Chrome rejects http://[::1]:* here

/** TEAM_CALL_FRAME_ANCESTORS: origins separated by spaces or commas (https://host[:port], http://host[:port]). A bad one throws. */
export function frameAncestorsFromEnv(raw: string | undefined): string[] {
  const list = (raw ?? "").split(/[\s,]+/).filter(Boolean);
  for (const o of list) if (!/^https?:\/\/[a-z0-9.-]+(:(\d{1,5}|\*))?$/i.test(o)) throw new Error(`TEAM_CALL_FRAME_ANCESTORS: ${o} is not an origin like https://bb.example.com`);
  return list;
}

/** The page; `livekitUrl` (wss://…) is the only other origin it may connect to. */
export function callPage(livekitUrl: string, extraAncestors: string[] = []): Response {
  const http = livekitUrl.replace(/^ws/, "http"); // livekit-client checks a failed connection over https://…/rtc/validate
  return new Response(html, {
    headers: {
      ...common,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ${livekitUrl} ${http}; media-src 'self' blob: mediastream:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${[...LOOPBACK_ANCESTORS, ...extraAncestors].join(" ")}`,
      "permissions-policy": "camera=(self), microphone=(self), display-capture=()",
    },
  });
}

export async function callAsset(name: "page.js" | "page.css"): Promise<Response> {
  if (name === "page.css") return new Response(css, { headers: { ...common, "content-type": "text/css; charset=utf-8" } });
  return new Response(await callScript(), { headers: { ...common, "content-type": "text/javascript; charset=utf-8" } });
}
