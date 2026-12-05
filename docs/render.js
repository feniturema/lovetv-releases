// Renders a message into the bitmap the TV draws (same format as
// firmware/tools/send_msg.py): at most 2 lines inside 130x34 px, 4-bit alpha,
// 2 px per byte, high nibble first. The phone's own fonts do the work, so any
// language and emoji are fine; the TV never needs a font for them.
"use strict";

const MSG = {
  MAX_W: 130,
  MAX_H: 34,
  LINE_H: 16,
  SIZES: [13, 12, 11], // shrink before truncating
  FONT: '-apple-system, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif',
};

const measureCtx = document.createElement("canvas").getContext("2d");

function fontAt(size) {
  return `600 ${size}px ${MSG.FONT}`;
}

// Greedy wrap. CJK breaks anywhere; Latin words move to the next line whole
// when they can.
function wrap(text, size) {
  measureCtx.font = fontAt(size);
  const fits = (s) => measureCtx.measureText(s).width <= MSG.MAX_W;
  const chars = Array.from(text); // keeps emoji / surrogate pairs together
  const lines = [];
  let cur = "";
  for (const ch of chars) {
    if (fits(cur + ch) || !cur) {
      cur += ch;
      continue;
    }
    const space = cur.lastIndexOf(" ");
    if (/\S/.test(ch) && /[A-Za-z0-9]$/.test(cur) && space > 0) {
      lines.push(cur.slice(0, space));
      cur = cur.slice(space + 1) + ch;
    } else {
      lines.push(cur);
      cur = ch === " " ? "" : ch;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function layout(text) {
  let lines = [];
  for (const size of MSG.SIZES) {
    lines = wrap(text, size);
    if (lines.length <= 2) return { size, lines, truncated: false };
  }
  const size = MSG.SIZES[MSG.SIZES.length - 1];
  measureCtx.font = fontAt(size);
  lines = lines.slice(0, 2);
  let last = Array.from(lines[1]);
  while (last.length && measureCtx.measureText(last.join("") + "…").width > MSG.MAX_W) last.pop();
  lines[1] = last.join("") + "…";
  return { size, lines, truncated: true };
}

// Returns {w, h, a4: Uint8Array, alpha: Uint8Array (8-bit, for preview), size, truncated}.
function renderMessage(raw) {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const { size, lines, truncated } = layout(text);

  measureCtx.font = fontAt(size);
  const widest = Math.max(...lines.map((l) => measureCtx.measureText(l).width));
  const w = Math.max(1, Math.min(MSG.MAX_W, Math.ceil(widest)));
  const h = MSG.LINE_H * lines.length;

  // Draw white on black at exactly 1 canvas px = 1 TV px, then use brightness
  // as coverage. Colour emoji become a grey silhouette, which reads fine.
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  ctx.font = fontAt(size);
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, 0, i * MSG.LINE_H + MSG.LINE_H / 2));
  const px = ctx.getImageData(0, 0, w, h).data;

  const alpha = new Uint8Array(w * h);
  const rowBytes = (w + 1) >> 1;
  const a4 = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      const q = Math.min(15, Math.round(lum / 17));
      alpha[y * w + x] = q * 17;
      a4[y * rowBytes + (x >> 1)] |= x & 1 ? q : q << 4;
    }
  }
  return { w, h, a4, alpha, size, truncated };
}

function toBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
