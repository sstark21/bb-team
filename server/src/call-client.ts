// The script of the call page (call-page.ts bundles it with livekit-client at
// startup and serves it from the room's own origin: no CDN, CSP script-src 'self').
// Runs in a browser tab or in the iframe of the «Команда» page.
//
// Media only flows: nothing is recorded or stored. Every remote microphone is a
// track of its own, keyed by the member id (participant identity) in `voices`;
// a live transcript (GH-22) would read speakers from there.
import { ConnectionState, DisconnectReason, MediaDeviceFailure, type Participant, type RemoteAudioTrack, type RemoteTrack, type RemoteTrackPublication, type RemoteParticipant, Room, RoomEvent, Track } from "livekit-client";

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const note = el<HTMLDivElement>("note");
const tiles = el<HTMLDivElement>("tiles");
const people = el<HTMLUListElement>("people");
const sounds = el<HTMLDivElement>("sounds");
const micBtn = el<HTMLButtonElement>("mic");
const camBtn = el<HTMLButtonElement>("cam");
const audioBtn = el<HTMLButtonElement>("audio");
const leaveBtn = el<HTMLButtonElement>("leave");
const againBtn = el<HTMLButtonElement>("again");
const say = (t: string) => {
  note.hidden = !t;
  note.textContent = t;
};

type Data = { url: string; token: string };
const KEY = "bb-team-call";

/** The fragment holds the token: take it out of the address at once, so it does not stay in history or a copied link. This tab keeps it for a reload. */
function readFragment(): Data | null {
  let raw = location.hash.slice(1);
  history.replaceState(null, "", location.pathname + location.search);
  try {
    if (raw) sessionStorage.setItem(KEY, raw);
    else raw = sessionStorage.getItem(KEY) ?? "";
  } catch {}
  try {
    const d = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<Data>;
    if (typeof d.url !== "string" || typeof d.token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(d.token)) return null;
    const u = new URL(d.url);
    return u.protocol === "wss:" || u.protocol === "ws:" ? { url: u.origin, token: d.token } : null;
  } catch {
    return null;
  }
}

const room = new Room({ adaptiveStream: true, dynacast: true });
/** Remote microphones by member id: one track per speaker. */
const voices = new Map<string, RemoteAudioTrack>();

function tile(p: Participant): HTMLDivElement {
  const id = `tile-${p.identity}`;
  let t = document.getElementById(id) as HTMLDivElement | null;
  if (!t) {
    t = document.createElement("div");
    t.id = id;
    t.className = "tile";
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true; // the sound plays from its own <audio>
    const label = document.createElement("span");
    label.className = "label";
    t.append(video, label);
    tiles.append(t);
  }
  return t;
}

function render() {
  const all: Participant[] = [room.localParticipant, ...room.remoteParticipants.values()];
  const live = new Set(all.map((p) => `tile-${p.identity}`));
  for (const t of [...tiles.children]) if (!live.has(t.id)) t.remove();
  people.replaceChildren();
  for (const p of all) {
    const me = p === room.localParticipant;
    const name = (p.name || p.identity) + (me ? " (вы)" : "");
    const li = document.createElement("li");
    li.textContent = `${p.isMicrophoneEnabled ? "🎙" : "🔇"} ${name}`;
    li.className = p.isSpeaking ? "speaking" : "";
    li.dataset.identity = p.identity;
    people.append(li);

    const t = tile(p);
    t.classList.toggle("speaking", p.isSpeaking);
    (t.querySelector(".label") as HTMLSpanElement).textContent = name;
    const video = t.querySelector("video") as HTMLVideoElement;
    const cam = p.getTrackPublication(Track.Source.Camera);
    const track = cam && !cam.isMuted ? cam.track : undefined;
    if (track) {
      if (!track.attachedElements.includes(video)) track.attach(video);
      t.classList.add("has-video");
    } else {
      t.classList.remove("has-video");
      video.srcObject = null;
    }
  }
  const mic = room.localParticipant.isMicrophoneEnabled;
  const camOn = room.localParticipant.isCameraEnabled;
  micBtn.textContent = mic ? "🎙 Микрофон вкл" : "🔇 Микрофон выкл";
  micBtn.setAttribute("aria-pressed", String(mic));
  camBtn.textContent = camOn ? "📷 Камера вкл" : "📷 Камера выкл";
  camBtn.setAttribute("aria-pressed", String(camOn));
  audioBtn.hidden = room.canPlaybackAudio;
}

function onSubscribed(track: RemoteTrack, _pub: RemoteTrackPublication, p: RemoteParticipant) {
  if (track.kind === Track.Kind.Audio) {
    const a = track.attach();
    a.dataset.identity = p.identity;
    sounds.append(a);
    if (track.source === Track.Source.Microphone) voices.set(p.identity, track as RemoteAudioTrack);
  }
  render();
}
function onUnsubscribed(track: RemoteTrack, _pub: RemoteTrackPublication, p: RemoteParticipant) {
  for (const e of track.detach()) e.remove();
  if (voices.get(p.identity) === track) voices.delete(p.identity);
  render();
}

const camErr = (e: unknown) => {
  const f = MediaDeviceFailure.getFailure(e);
  if (f === MediaDeviceFailure.PermissionDenied || f === MediaDeviceFailure.NotFound) return "Камера здесь недоступна (в приложении bb для Mac её нет). Для видео откройте созвон «В браузере».";
  return `Камера не включилась: ${e instanceof Error ? e.message : String(e)}`;
};
const micErr = (e: unknown) => {
  const f = MediaDeviceFailure.getFailure(e);
  if (f === MediaDeviceFailure.PermissionDenied) return "Нет доступа к микрофону: разрешите его для этой страницы.";
  if (f === MediaDeviceFailure.NotFound) return "Микрофон не найден.";
  return `Микрофон не включился: ${e instanceof Error ? e.message : String(e)}`;
};

async function toggle(kind: "mic" | "cam") {
  const lp = room.localParticipant;
  try {
    if (kind === "mic") await lp.setMicrophoneEnabled(!lp.isMicrophoneEnabled);
    else await lp.setCameraEnabled(!lp.isCameraEnabled);
    say("");
  } catch (e) {
    say(kind === "mic" ? micErr(e) : camErr(e));
  }
  render();
}

const leftText: Partial<Record<DisconnectReason, string>> = {
  [DisconnectReason.CLIENT_INITIATED]: "Вы вышли из созвона.",
  [DisconnectReason.DUPLICATE_IDENTITY]: "Вы вошли в этот созвон в другом окне.",
  [DisconnectReason.ROOM_DELETED]: "Созвон завершён.",
  [DisconnectReason.PARTICIPANT_REMOVED]: "Вас отключили от созвона.",
};

async function connect(d: Data) {
  againBtn.hidden = true;
  leaveBtn.disabled = false;
  say("Подключаюсь…");
  try {
    await room.connect(d.url, d.token);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    say(/401|403|expired|token/i.test(m) ? "Ссылка на созвон устарела. Откройте его заново из чата." : `Не подключился к созвону (${m}). Если он уже завершён, начните новый в чате.`);
    againBtn.hidden = false;
    return;
  }
  say("");
  render();
  // microphone on by default, camera off: the person turns it on
  try {
    await room.localParticipant.setMicrophoneEnabled(true);
  } catch (e) {
    say(micErr(e));
  }
  render();
}

const data = readFragment();
if (!data) {
  say("Ссылка на созвон повреждена. Откройте его заново из чата.");
  for (const b of [micBtn, camBtn, leaveBtn]) b.disabled = true;
} else {
  room
    .on(RoomEvent.ParticipantConnected, render)
    .on(RoomEvent.ParticipantDisconnected, render)
    .on(RoomEvent.TrackSubscribed, onSubscribed)
    .on(RoomEvent.TrackUnsubscribed, onUnsubscribed)
    .on(RoomEvent.TrackMuted, render)
    .on(RoomEvent.TrackUnmuted, render)
    .on(RoomEvent.LocalTrackPublished, render)
    .on(RoomEvent.LocalTrackUnpublished, render)
    .on(RoomEvent.ActiveSpeakersChanged, render)
    .on(RoomEvent.ParticipantNameChanged, render)
    .on(RoomEvent.AudioPlaybackStatusChanged, render)
    .on(RoomEvent.ConnectionStateChanged, (s) => {
      if (s === ConnectionState.Reconnecting || s === ConnectionState.SignalReconnecting) say("Связь пропала, переподключаюсь…");
      else if (s === ConnectionState.Connected) say("");
    })
    .on(RoomEvent.Disconnected, (reason) => {
      for (const e of sounds.querySelectorAll("audio")) e.remove();
      voices.clear();
      tiles.replaceChildren();
      people.replaceChildren();
      say((reason !== undefined && leftText[reason]) || "Связь с созвоном потеряна.");
      leaveBtn.disabled = true;
      againBtn.hidden = reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.PARTICIPANT_REMOVED;
    });
  micBtn.onclick = () => void toggle("mic");
  camBtn.onclick = () => void toggle("cam");
  audioBtn.onclick = () => void room.startAudio().then(render);
  leaveBtn.onclick = () => void room.disconnect();
  againBtn.onclick = () => void connect(data);
  // closing the tab or the bb window: leave at once instead of after LiveKit's timeout
  addEventListener("pagehide", () => void room.disconnect());
  void connect(data);
}
