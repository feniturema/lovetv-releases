// LoveTV phone page: connect to EMQX over WSS, show whether the TV is online,
// preview the message on the TV's real wallpaper pixels, send it, show the ack.
// No secrets in this file: the password is typed once and kept in localStorage.
"use strict";

const CFG = {
  url: "wss://n607a11a.ala.asia-southeast1.emqxsl.com:8084/mqtt",
  user: "lovetv-web",
  root: "lovetv/tv1",
  tz: "Asia/Kuala_Lumpur",
  city: "Kuala Lumpur",
  nightStart: 23, // same as firmware config.h
  nightEnd: 8,
  passKey: "lovetv.webpass",
  ackTimeoutMs: 20000,
};

// Colours from firmware/include/ui_home_art.h (RGB565 -> RGB).
const THEME = {
  day: { bg: "assets/widget_day.png", text: [255, 255, 255], sub: [255, 238, 230] },
  night: { bg: "assets/widget_night.png", text: [198, 206, 230], sub: [107, 117, 140] },
};
// Widget origin inside the preview crop (see tools/gen_web_preview.py).
const WX = 10 + 12;
const WY = 10;

const $ = (id) => document.getElementById(id);
const els = {
  status: $("status"), statusText: $("status-text"), herTime: $("her-time"),
  preview: $("preview"), note: $("preview-note"), text: $("text"), fit: $("fit"),
  send: $("send"), delivery: $("delivery"), settings: $("settings"),
  login: $("login"), loginForm: $("login-form"), pass: $("pass"), loginError: $("login-error"),
  forget: $("forget"),
};

let client = null;
let tvOnline = null; // null = unknown
let pending = null; // {id, timer}
const images = {};

// ---------- time on her side ----------
function herClock() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: CFG.tz, hour: "numeric", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { hour: get("hour"), minute: get("minute") };
}
function isNight(hour) {
  return CFG.nightStart > CFG.nightEnd
    ? hour >= CFG.nightStart || hour < CFG.nightEnd
    : hour >= CFG.nightStart && hour < CFG.nightEnd;
}
function updateHerTime() {
  const { hour, minute } = herClock();
  const hm = `${hour}:${String(minute).padStart(2, "0")}`;
  els.herTime.textContent = `Her time ${hm} · ${CFG.city}` + (isNight(hour) ? " · night mode, no chime" : "");
  drawPreview();
}

// ---------- preview ----------
function loadImage(src) {
  if (!images[src]) {
    images[src] = new Image();
    images[src].onload = drawPreview;
    images[src].src = src;
  }
  return images[src];
}

function blendAlpha(img, alpha, w, h, x0, y0, rgb) {
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alpha[y * w + x] / 255;
      if (!a) continue;
      const i = ((y0 + y) * img.width + (x0 + x)) * 4;
      for (let k = 0; k < 3; k++) d[i + k] = Math.round(rgb[k] * a + d[i + k] * (1 - a));
    }
  }
}

function drawText(ctx, s, x, y, font, rgb, track = 0, alignRight = false) {
  ctx.font = font;
  ctx.fillStyle = `rgb(${rgb.join(",")})`;
  ctx.textBaseline = "top";
  const chars = Array.from(s);
  const width = chars.reduce((w, c) => w + ctx.measureText(c).width + track, -track);
  let cx = alignRight ? x - width : x;
  for (const c of chars) {
    ctx.fillText(c, cx, y);
    cx += ctx.measureText(c).width + track;
  }
}

function drawPreview() {
  const { hour, minute } = herClock();
  const theme = isNight(hour) ? THEME.night : THEME.day;
  const bg = loadImage(theme.bg);
  const c = els.preview;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!bg.complete || !bg.naturalWidth) return;
  ctx.drawImage(bg, 0, 0);

  const msg = renderMessage(els.text.value);
  const sys = '-apple-system, "SF Pro Text", "Inter", sans-serif';
  drawText(ctx, "FOR YOU", WX, WY + 6, `700 10px ${sys}`, theme.sub, 0.6);
  drawText(ctx, `${hour}:${String(minute).padStart(2, "0")}`, WX + MSG.MAX_W, WY + 4,
    `600 11px ${sys}`, theme.sub, 0, true);
  if (!msg) {
    drawText(ctx, "Your words appear here", WX, WY + 26, `600 13px ${MSG.FONT}`, theme.sub);
    return;
  }
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const top = msg.h <= 18 ? WY + 26 : WY + 20; // same rule as ui_home.cpp
  blendAlpha(img, msg.alpha, msg.w, msg.h, WX, top, theme.text);
  ctx.putImageData(img, 0, 0);
}

function onInput() {
  const msg = renderMessage(els.text.value);
  if (!msg) els.fit.textContent = "";
  else if (msg.truncated) els.fit.textContent = "Too long, the end will be cut off";
  else if (msg.size < MSG.SIZES[0]) els.fit.textContent = "Fits (smaller text)";
  else els.fit.textContent = "Fits";
  updateSendButton();
  requestAnimationFrame(drawPreview);
}

// ---------- connection ----------
function setPill(state, text) {
  els.status.dataset.state = state;
  els.statusText.textContent = text;
}
function showTvState() {
  if (!client || !client.connected) return;
  if (tvOnline === true) setPill("online", "TV online");
  else if (tvOnline === false) setPill("offline", "TV offline");
  else setPill("connecting", "Checking TV…");
}
function updateSendButton() {
  els.send.disabled = !(client && client.connected && els.text.value.trim() && !pending);
}

function openLogin(error = "") {
  els.loginError.textContent = error;
  els.pass.value = "";
  if (!els.login.open) els.login.showModal();
  setTimeout(() => els.pass.focus(), 50);
}

function connect(password) {
  if (client) client.end(true);
  tvOnline = null;
  setPill("connecting", "Connecting…");
  const c = mqtt.connect(CFG.url, {
    username: CFG.user,
    password,
    clientId: "web-" + Math.random().toString(16).slice(2, 10),
    clean: true,
    keepalive: 30,
    reconnectPeriod: 3000,
    connectTimeout: 10000,
  });
  client = c;
  c.on("connect", () => {
    c.subscribe([`${CFG.root}/status`, `${CFG.root}/evt`], { qos: 1 });
    showTvState();
    updateSendButton();
  });
  c.on("reconnect", () => setPill("connecting", "Reconnecting…"));
  c.on("offline", () => { setPill("offline", "No connection"); updateSendButton(); });
  c.on("error", (err) => {
    const auth = /not authori[sz]ed|bad user ?name or password/i.test(err.message) || [4, 5, 134, 135].includes(err.code);
    if (auth) {
      c.end(true);
      localStorage.removeItem(CFG.passKey);
      setPill("offline", "Not connected");
      openLogin("Wrong password. Try again.");
    }
  });
  c.on("message", onMessage);
}

function onMessage(topic, payload) {
  let data;
  try { data = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
  if (topic.endsWith("/status")) {
    tvOnline = data.online === true;
    showTvState();
  } else if (topic.endsWith("/evt") && pending && data.id === pending.id) {
    clearTimeout(pending.timer);
    pending = null;
    if (data.type === "ack") {
      els.delivery.textContent = "Delivered. It's on her screen now ♡";
      els.text.value = "";
      onInput();
    } else {
      els.delivery.textContent = `The TV refused it: ${data.detail || "unknown error"}`;
    }
    updateSendButton();
  }
}

function send() {
  const msg = renderMessage(els.text.value);
  if (!msg || !client || !client.connected || pending) return;
  const id = Math.random().toString(16).slice(2, 10);
  const payload = JSON.stringify({
    type: "msg", id, ts: Math.floor(Date.now() / 1000), w: msg.w, h: msg.h, a4: toBase64(msg.a4),
  });
  pending = { id, timer: null };
  updateSendButton();
  els.delivery.textContent = "Sending…";
  client.publish(`${CFG.root}/cmd`, payload, { qos: 1 }, (err) => {
    if (err) {
      pending = null;
      els.delivery.textContent = "Couldn't send. Check the connection and try again.";
      updateSendButton();
      return;
    }
    if (!pending || pending.id !== id) return; // the ack already arrived
    if (tvOnline === false) {
      // The TV keeps a persistent session, so the broker holds it until it's back.
      pending = null;
      els.delivery.textContent = "Sent. The TV is offline; it will show up when it reconnects.";
      updateSendButton();
      return;
    }
    els.delivery.textContent = "Sent. Waiting for the TV…";
    pending.timer = setTimeout(() => {
      pending = null;
      els.delivery.textContent = "Sent, but the TV hasn't confirmed yet. It will show when the TV receives it.";
      updateSendButton();
    }, CFG.ackTimeoutMs);
  });
}

// ---------- wiring ----------
els.text.addEventListener("input", onInput);
els.send.addEventListener("click", send);
els.settings.addEventListener("click", () => openLogin());
els.status.addEventListener("click", () => { if (!client || !client.connected) openLogin(); });
els.loginForm.addEventListener("submit", () => {
  const p = els.pass.value;
  if (!p) return;
  localStorage.setItem(CFG.passKey, p);
  connect(p);
});
els.forget.addEventListener("click", () => {
  localStorage.removeItem(CFG.passKey);
  if (client) client.end(true);
  client = null;
  setPill("offline", "Not connected");
  els.loginError.textContent = "Password removed from this phone.";
  updateSendButton();
});

updateHerTime();
setInterval(updateHerTime, 30000);
onInput();
const saved = localStorage.getItem(CFG.passKey);
if (saved) connect(saved);
else {
  setPill("offline", "Tap to connect");
  openLogin();
}
