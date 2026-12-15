// The page of one JaaS call. It runs on the room's origin, so 8x8's
// external_api.js never runs inside bb, and it works both in an iframe on the
// «Команда» page and in a browser tab. Everything it needs comes in the URL
// fragment (never sent to a server): app id, room, the member's JWT and the
// presence ticket. The page itself holds no secrets and needs no token.
const html = `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Созвон</title>
<style>
  html, body, #call { height: 100%; margin: 0; }
  body { background: #111; color: #ddd; font: 14px system-ui, sans-serif; }
  #note { padding: 16px; }
</style>
<div id="note">Подключаюсь…</div>
<div id="call"></div>
<script>
(() => {
  const note = document.getElementById("note");
  const say = (t) => { note.hidden = !t; note.textContent = t; };
  // The fragment holds the JWT and the ticket: take it out of the address at once,
  // so it does not stay in history or a copied link. This tab keeps it for a reload.
  let raw = location.hash.slice(1);
  history.replaceState(null, "", location.pathname + location.search);
  try {
    if (raw) sessionStorage.setItem("bb-team-call", raw);
    else raw = sessionStorage.getItem("bb-team-call") || "";
  } catch {}
  let d;
  try {
    d = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/")));
  } catch { return say("Ссылка на созвон повреждена. Откройте его заново из чата."); }
  if (!/^vpaas-magic-cookie-[a-zA-Z0-9]+$/.test(d.appId) || !/^[\\w-]+$/.test(d.room)) return say("Ссылка на созвон повреждена.");
  let timer = null;
  const report = (state) => fetch("/api/call/presence", {
    method: "POST",
    keepalive: true,
    headers: { "content-type": "application/json", authorization: "Bearer " + d.ticket },
    body: JSON.stringify({ state }),
  }).catch(() => {});
  const leave = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    report("out");
  };
  addEventListener("pagehide", leave);
  const s = document.createElement("script");
  s.src = "https://8x8.vc/" + d.appId + "/external_api.js";
  s.onerror = () => say("Не загрузился 8x8.vc. Проверьте сеть или блокировщик.");
  s.onload = () => {
    say("");
    const api = new JitsiMeetExternalAPI("8x8.vc", {
      roomName: d.appId + "/" + d.room,
      jwt: d.jwt,
      parentNode: document.getElementById("call"),
    });
    api.addListener("videoConferenceJoined", () => {
      report("in");
      if (!timer) timer = setInterval(() => report("in"), 20000);
    });
    api.addListener("videoConferenceLeft", leave);
    api.addListener("readyToClose", () => { leave(); api.dispose(); say("Вы вышли из созвона."); });
  };
  document.head.appendChild(s);
})();
</script>
</html>
`;

export const callPage = () =>
  new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline' https://8x8.vc; style-src 'unsafe-inline'; connect-src 'self'; frame-src https://8x8.vc; base-uri 'none'; form-action 'none'",
    },
  });
