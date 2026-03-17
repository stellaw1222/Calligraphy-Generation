const el = {
  langZh: document.getElementById("langZh"),
  langEn: document.getElementById("langEn"),
  mbti: document.getElementById("mbti"),
  text: document.getElementById("text"),
  textEn: document.getElementById("textEn"),
  textZhFromEn: document.getElementById("textZhFromEn"),
  modeZh: document.getElementById("modeZh"),
  modeEn: document.getElementById("modeEn"),
  labelMbti: document.getElementById("labelMbti"),
  labelTextZh: document.getElementById("labelTextZh"),
  hintZh: document.getElementById("hintZh"),
  labelTextEn: document.getElementById("labelTextEn"),
  hintEn: document.getElementById("hintEn"),
  labelTranslated: document.getElementById("labelTranslated"),
  generate: document.getElementById("generate"),
  reset: document.getElementById("reset"),
  download: document.getElementById("download"),
  canvas: document.getElementById("canvas"),
  legend: document.getElementById("legend"),
  status: document.getElementById("status"),
};

const state = {
  running: false,
  paused: false,
  lang: "zh",
  points: [],
  idx: 0,
  style: null,
  seed: 0,
  renderText: "",
  sps: 0,
  nMax: 0,
  penPrev: null,
  strokesTotal: 0,
  raf: 0,
  canvasSize: { w: 0, h: 0, dpr: 1 },
  lastFrameTs: 0,
  stampsBudget: 0,
  translateCache: new Map(),
  translateAbort: null,
  hanziCache: new Map(),
  hanziAbort: null,
};

const ctx = el.canvas.getContext("2d", { alpha: false });
const paperCanvas = document.createElement("canvas");
const paperCtx = paperCanvas.getContext("2d", { alpha: false });
const inkCanvas = document.createElement("canvas");
const inkCtx = inkCanvas.getContext("2d", { alpha: true });
const targetCanvas = document.createElement("canvas");
const targetCtx = targetCanvas.getContext("2d", { alpha: true, willReadFrequently: true });

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return function () {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

async function loadHanziData(ch, signal) {
  const c = String(ch || "");
  if (!/[\u4e00-\u9fff]/.test(c)) return null;
  if (state.hanziCache.has(c)) return state.hanziCache.get(c);

  const urls = [
    `https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0.1/${encodeURIComponent(c)}.json`,
    `https://unpkg.com/hanzi-writer-data@2.0.1/${encodeURIComponent(c)}.json`,
  ];

  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error("hanzi_data_http");
      const data = await res.json();
      if (!data || !Array.isArray(data.strokes) || !Array.isArray(data.medians)) {
        throw new Error("hanzi_data_shape");
      }
      state.hanziCache.set(c, data);
      return data;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("hanzi_data_failed");
}

function looksLikeChinese(s) {
  return /[\u4e00-\u9fff]/.test(String(s || ""));
}

async function translateEnToZh(enText) {
  const q = String(enText || "").trim();
  if (!q) return "";
  if (looksLikeChinese(q)) return q;
  if (state.translateCache.has(q)) return state.translateCache.get(q);

  if (state.translateAbort) state.translateAbort.abort();
  state.translateAbort = new AbortController();
  const signal = state.translateAbort.signal;

  const endpoints = [
    async () => {
      const res = await fetch("https://libretranslate.de/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q, source: "en", target: "zh", format: "text" }),
        signal,
      });
      if (!res.ok) throw new Error("libretranslate_failed");
      const data = await res.json();
      return String(data.translatedText || "").trim();
    },
    async () => {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=en|zh-CN`;
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error("mymemory_failed");
      const data = await res.json();
      return String(data?.responseData?.translatedText || "").trim();
    },
  ];

  let lastErr = null;
  for (const fn of endpoints) {
    try {
      const out = await fn();
      if (out) {
        state.translateCache.set(q, out);
        return out;
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("translate_failed");
}

function parseMBTI(type) {
  const t = String(type || "").trim().toUpperCase();
  const ok = /^[EI][NS][TF][JP]$/.test(t);
  if (!ok) return { EI: "I", NS: "S", TF: "F", JP: "J" };
  return { EI: t[0], NS: t[1], TF: t[2], JP: t[3] };
}

const MBTI_TYPES = [
  "INTJ",
  "INTP",
  "ENTJ",
  "ENTP",
  "INFJ",
  "INFP",
  "ENFJ",
  "ENFP",
  "ISTJ",
  "ISFJ",
  "ESTJ",
  "ESFJ",
  "ISTP",
  "ISFP",
  "ESTP",
  "ESFP",
];

const MBTI_WORDS_ZH = {
  INTJ: "谋略",
  INTP: "思考",
  ENTJ: "领导",
  ENTP: "辩论",
  INFJ: "领悟",
  INFP: "真诚",
  ENFJ: "和谐",
  ENFP: "光明",
  ISTJ: "安定",
  ISFJ: "守护",
  ESTJ: "执行",
  ESFJ: "温暖",
  ISTP: "沉稳",
  ISFP: "柔美",
  ESTP: "冲劲",
  ESFP: "快乐",
};

function styleFromMBTI(type) {
  const { EI, NS, TF, JP } = parseMBTI(type);

  const outward = EI === "E";
  const abstract = NS === "N";
  const sharp = TF === "T";
  const regular = JP === "J";

  const expansion = outward ? 0.18 : -0.12;
  const order = regular ? (outward ? "radial_out" : "radial_in") : "random";
  const threshold = 12;
  const dropout = abstract ? (regular ? 0.06 : 0.12) : 0;
  const step = abstract ? (regular ? 3 : 5) : regular ? 2 : 3;
  const jitterPx = abstract ? (regular ? 1.6 : 4.2) : regular ? 0.05 : 1.4;
  const radius = sharp ? (regular ? 1 : 2) : regular ? 4 : 5;
  const shearMax = regular ? 0.0 : abstract ? 0.52 : 0.36;
  const rotMax = regular ? 0.0 : abstract ? 0.38 : 0.24;
  const skipProb = abstract ? (regular ? 0.06 : 0.14) : 0;

  const spread = outward ? 1.18 : 0.92;
  const charRotMax = regular ? 0.0 : abstract ? 0.10 : 0.05;
  const charJitter = regular ? 0 : abstract ? 0.05 : 0.02;
  const stylizeBlur = 0;
  const morphR = sharp ? 1 : 1;
  const scaleX = outward ? 1.18 : 0.90;
  const scaleY = outward ? 1.06 : 0.96;
  const alphaTh = sharp ? 96 : 72;
  const rowGap = outward ? 1.10 : 0.96;
  const strokeWidth = sharp ? 0.014 : 0.024;
  const pressurePow = sharp ? 2.6 : 0.85;
  const minK = sharp ? 0.04 : 0.58;
  const jitterMul = abstract ? 0.22 : 0.06;
  const dryProb = 0.0;
  const free = JP === "P";
  const waveAmp = free ? 0.075 : 0.0;
  const rotChar = free ? (abstract ? 0.14 : 0.10) : 0.0;

  return {
    EI,
    NS,
    TF,
    JP,
    expansion,
    order,
    threshold,
    dropout,
    step,
    jitterPx,
    radius,
    shearMax,
    rotMax,
    skipProb,
    spread,
    charRotMax,
    charJitter,
    stylizeBlur,
    morphR,
    scaleX,
    scaleY,
    alphaTh,
    rowGap,
    strokeWidth,
    pressurePow,
    minK,
    jitterMul,
    dryProb,
    waveAmp,
    rotChar,
  };
}

function roundRectPath(c, x, y, w, h, r) {
  const rr = clamp(r, 0, Math.min(w, h) / 2);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

function drawPaperTile(c, x, y, w, h, seed) {
  c.save();
  roundRectPath(c, x, y, w, h, Math.max(8, Math.min(w, h) * 0.04));
  c.clip();
  c.fillStyle = "#f5ead8";
  c.fillRect(x, y, w, h);

  const rnd = mulberry32((seed ^ 0xa511e9b3) >>> 0);
  const dots = Math.floor((w * h) / 520);
  c.fillStyle = "rgba(0,0,0,0.03)";
  for (let i = 0; i < dots; i++) {
    const px = x + rnd() * w;
    const py = y + rnd() * h;
    const r = 0.4 + rnd() * 1.0;
    c.beginPath();
    c.arc(px, py, r, 0, Math.PI * 2);
    c.fill();
  }

  const grad = c.createRadialGradient(x + w * 0.35, y + h * 0.25, 10, x + w * 0.5, y + h * 0.5, Math.max(w, h) * 0.75);
  grad.addColorStop(0, "rgba(255,255,255,0.22)");
  grad.addColorStop(1, "rgba(0,0,0,0.10)");
  c.fillStyle = grad;
  c.fillRect(x, y, w, h);

  c.restore();

  c.save();
  c.strokeStyle = "rgba(15, 23, 42, 0.10)";
  c.lineWidth = Math.max(1, Math.min(w, h) * 0.006);
  roundRectPath(c, x, y, w, h, Math.max(8, Math.min(w, h) * 0.04));
  c.stroke();
  c.restore();
}

function drawBrushStamp(c, x, y, r, ang, sharp) {
  if (!sharp) {
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
    return;
  }
  c.save();
  c.translate(x, y);
  c.rotate(ang);
  c.fillRect(-r * 1.65, -r * 0.55, r * 3.3, r * 1.1);
  c.restore();
}

function drawHanziStroke(c, pts, baseR, seed, style, strokeIndex) {
  if (!pts || pts.length < 2) return;
  const rnd = mulberry32((seed ^ ((strokeIndex + 1) * 0x9e3779b1)) >>> 0);
  const sharp = style.TF === "T";
  const dry = style.dryProb || 0;
  const jitter = baseR * (style.jitterMul || 0.1);
  const pPow = style.pressurePow || (sharp ? 2.0 : 1.05);
  const minK = style.minK || (sharp ? 0.10 : 0.34);

  if (!sharp) {
    c.save();
    c.strokeStyle = "#000";
    c.lineCap = "round";
    c.lineJoin = "round";
    c.lineWidth = baseR * 2.1;
    c.beginPath();
    c.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]);
    c.stroke();
    c.restore();
  }

  const dists = new Float32Array(pts.length);
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i][0] - pts[i - 1][0];
    const dy = pts[i][1] - pts[i - 1][1];
    total += Math.hypot(dx, dy);
    dists[i] = total;
  }
  if (total <= 0.0001) return;

  c.fillStyle = "#000";
  for (let i = 1; i < pts.length; i++) {
    const ax0 = pts[i - 1][0] + (rnd() - 0.5) * jitter;
    const ay0 = pts[i - 1][1] + (rnd() - 0.5) * jitter;
    const bx0 = pts[i][0] + (rnd() - 0.5) * jitter;
    const by0 = pts[i][1] + (rnd() - 0.5) * jitter;
    const dx = bx0 - ax0;
    const dy = by0 - ay0;
    const seg = Math.hypot(dx, dy);
    if (seg <= 0.0001) continue;
    const steps = Math.max(1, Math.ceil(seg / Math.max(0.55, baseR * 0.30)));
    const ang = Math.atan2(dy, dx);
    for (let s = 0; s <= steps; s++) {
      const u = s / steps;
      const px = ax0 + dx * u;
      const py = ay0 + dy * u;
      const t = (dists[i - 1] + (dists[i] - dists[i - 1]) * u) / total;
      const pressure = Math.pow(Math.sin(Math.PI * t), pPow);
      const r = baseR * (minK + (1 - minK) * pressure);
      if (dry && pressure < 0.35 && rnd() < dry) continue;
      drawBrushStamp(c, px, py, r, ang, sharp);
    }
  }
}

function drawHanziChar(c, data, x, y, size, seed, style) {
  const s = size / 1024;
  c.save();
  c.translate(x, y + size);
  c.scale(s, -s);
  const medians = data?.medians || [];
  const baseR = size * (style.strokeWidth || 0.018);
  for (let i = 0; i < medians.length; i++) {
    drawHanziStroke(c, medians[i], baseR / s, seed, style, i);
  }
  c.restore();
}

function drawMBTITile(c, x, y, w, h, type, text, dataByChar) {
  const style = styleFromMBTI(type);
  const seed = hashString(type + "|" + text);
  drawPaperTile(c, x, y, w, h, seed);

  const pad = w * 0.08;
  const topH = h * 0.18;
  const botH = h * 0.18;
  const midY0 = y + topH;
  const midH = h - topH - botH;

  c.save();
  c.fillStyle = "rgba(15, 23, 42, 0.86)";
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.font = `700 ${Math.round(h * 0.07)}px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial`;
  c.fillText(type, x + w / 2, y + topH * 0.42);
  c.restore();

  const chars = Array.from(text);
  const n = chars.length;
  const cellW = (w - pad * 2) / (1 + (n - 1) * (style.spread || 1));
  const cell = Math.min(cellW, midH * 0.92);
  const kx = clamp(style.scaleX || 1, 0.78, 1.25);
  const ky = clamp(style.scaleY || 1, 0.82, 1.18);
  const gap = (cell * (style.spread || 1) * (style.rowGap || 1)) / 1.12;

  const startX = x + w / 2 - ((n - 1) * gap) / 2 - (cell * kx) / 2;
  const cy = midY0 + midH * 0.52;
  const jitter = (style.JP === "P" ? 0.06 : 0.0) * cell;
  const rotMax = style.JP === "P" ? 0.12 : 0.0;
  const rnd = mulberry32((seed ^ 0x243f6a88) >>> 0);

  for (let i = 0; i < n; i++) {
    const ch = chars[i];
    const data = dataByChar.get(ch);
    const cx = startX + i * gap + (rnd() - 0.5) * jitter;
    const wave = style.JP === "P" ? Math.sin(i * 1.15 + (seed % 17)) * cell * 0.05 : 0;
    const cyi = cy + wave + (rnd() - 0.5) * jitter * 0.4;
    const rot = (rnd() - 0.5) * rotMax;

    c.save();
    c.translate(cx + (cell * kx) / 2, cyi);
    if (rot) c.rotate(rot);
    c.scale(kx, ky);
    c.translate(-(cell * kx) / 2, -cell / 2);
    if (data) {
      drawHanziChar(c, data, 0, 0, cell, seed ^ ((i + 1) * 0x9e3779b9), style);
    } else {
      c.fillStyle = "#0b0b0b";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.font = `700 ${Math.round(cell * 0.78)}px ui-serif, "HanziPen SC", "STXingkai", "Xingkai SC", "Kaiti SC", "STKaiti", "KaiTi", serif`;
      c.fillText(ch, (cell * kx) / 2, cell / 2);
    }
    c.restore();
  }

  const word = MBTI_WORDS_ZH[type] || "";
  if (word) {
    c.save();
    c.fillStyle = "rgba(15, 23, 42, 0.72)";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = `600 ${Math.round(h * 0.055)}px ui-serif, "Songti SC", "STSong", "SimSun", serif`;
    c.fillText(word, x + w / 2, y + h - botH * 0.52);
    c.restore();
  }
}

function setLang(next) {
  const lang = next === "en" ? "en" : "zh";
  state.lang = lang;
  try {
    localStorage.setItem("ac_lang", lang);
  } catch {}

  const zh = lang === "zh";
  el.langZh.classList.toggle("isActive", zh);
  el.langEn.classList.toggle("isActive", !zh);
  el.modeZh.classList.toggle("hidden", !zh);
  el.modeEn.classList.toggle("hidden", zh);

  if (zh) {
    el.labelMbti.textContent = "MBTI 类型";
    el.labelTextZh.textContent = "要书写的内容";
    el.hintZh.textContent = "仅支持 1–4 个汉字（四字成语/短语）。";
    el.generate.textContent = "生成";
    el.reset.textContent = "重置";
    el.download.textContent = "导出 PNG";
  } else {
    el.labelMbti.textContent = "MBTI Type";
    el.labelTextEn.textContent = "English Input";
    el.hintEn.textContent = "Text will be translated into Chinese (1–4 characters) and rendered as calligraphy.";
    el.labelTranslated.textContent = "Chinese Translation (Editable)";
    el.generate.textContent = "Generate";
    el.reset.textContent = "Reset";
    el.download.textContent = "Export PNG";
  }
}

function updateLegend(style) {
  if (!style) {
    el.legend.innerHTML = "";
    return;
  }
  const rows = [
    ["E/I 字势", style.EI === "E" ? "外扩" : "内收"],
    ["N/S 表达", style.NS === "N" ? "抽象" : "清晰"],
    ["T/F 线条", style.TF === "T" ? "锋利" : "圆润"],
    ["J/P 结构", style.JP === "J" ? "规整" : "自由"],
  ];

  el.legend.innerHTML = rows
    .map(
      ([k, v]) =>
        `<div class="k"><span>${k}</span><span class="v">${v}</span></div>`,
    )
    .join("");
}

function setStatus(text) {
  el.status.textContent = text;
}

function resizeCanvases() {
  const rect = el.canvas.getBoundingClientRect();
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const w = Math.max(1, Math.floor(rect.width * dpr));
  const h = Math.max(1, Math.floor(rect.height * dpr));

  state.canvasSize = { w, h, dpr };

  el.canvas.width = w;
  el.canvas.height = h;

  paperCanvas.width = w;
  paperCanvas.height = h;
  inkCanvas.width = w;
  inkCanvas.height = h;
  targetCanvas.width = w;
  targetCanvas.height = h;

  drawPaper(paperCtx, w, h);
  clearInk();
  renderFrame(true);
}

function drawPaper(c, w, h) {
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, w, h);
  c.fillStyle = "#ffffff";
  c.fillRect(0, 0, w, h);
}

function clearInk() {
  inkCtx.setTransform(1, 0, 0, 1, 0, 0);
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
}

function normalizeText(raw) {
  const t = String(raw || "").replace(/\r/g, "").trim();
  return t;
}

function normalizeChinese(raw) {
  const s = normalizeText(raw).replace(/\s+/g, "");
  const chars = Array.from(s).filter((ch) => /[\u4e00-\u9fff]/.test(ch));
  return chars.join("");
}

function validateFourChars(raw, lang) {
  const zh = normalizeChinese(raw);
  if (!zh) {
    return {
      ok: false,
      text: "",
      message: lang === "en" ? "Please enter 1–4 Chinese characters" : "请输入 1–4 个汉字",
    };
  }
  if (zh.length > 4) {
    return {
      ok: false,
      text: zh,
      message:
        lang === "en"
          ? "Please limit to 1–4 Chinese characters"
          : "仅支持 1–4 个汉字（四字成语/短语）",
    };
  }
  return { ok: true, text: zh, message: "" };
}

function layoutLines(measureCtx, text, maxWidth) {
  const lines = [];
  const src = text.split("\n").filter((s) => s.length > 0);
  if (src.length > 1) return src;
  const s = src[0] || "";
  if (!s) return [];
  if (Array.from(s).length <= 4) return [s];

  let line = "";
  for (const ch of s) {
    const test = line + ch;
    const w = measureCtx.measureText(test).width;
    if (w <= maxWidth || line.length === 0) {
      line = test;
      continue;
    }
    lines.push(line);
    line = ch;
  }
  if (line) lines.push(line);
  return lines;
}

function fitTextToCanvas(style, text, w, h) {
  const padX = w * 0.08;
  const padY = h * 0.10;
  const maxW = w - padX * 2;
  const maxH = h - padY * 2;

  const fontFamily = `ui-serif, "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", "STSong", "SimSun", serif`;
  const weight = style.TF === "T" ? 700 : 600;
  const chars = Array.from(String(text || ""));
  const isRow = chars.length > 0 && chars.length <= 4 && !String(text || "").includes("\n");
  const k = clamp(1 + style.expansion, 0.62, 1.48);
  const spread = clamp(style.spread || 1, 0.62, 1.48);
  const rotPad = 1 + Math.abs(style.charRotMax || 0) * 1.2;
  const jitterPad = 1 + Math.abs(style.charJitter || 0) * 0.9;
  const scalePad = Math.max(Math.abs(style.scaleX || 1), Math.abs(style.scaleY || 1));
  const gapPad = clamp(style.rowGap || 1, 0.85, 1.25);
  const base = isRow ? Math.round(maxH * 0.72) : text.length <= 2 ? 280 : 240;

  let best = null;
  const rowCell = isRow ? maxW / (1 + (chars.length - 1) * spread) : 0;
  const rowMaxSize = isRow
    ? Math.floor(Math.min(base, (rowCell * 0.92) / (k * 1.08 * rotPad * jitterPad * scalePad * gapPad)))
    : base;

  for (let size = rowMaxSize; size >= 44; size -= 2) {
    targetCtx.font = `${weight} ${size}px ${fontFamily}`;
    const lines = layoutLines(targetCtx, text, maxW);
    if (lines.length === 0) continue;

    const lineH = size * 1.18 * (style.JP === "J" ? 1.0 : 1.06);
    const height = lines.length * lineH;
    const widest = Math.max(...lines.map((ln) => targetCtx.measureText(ln).width));
    if (height <= maxH && widest <= maxW) {
      best = { size, lines, lineH, weight, fontFamily, padX, padY };
      break;
    }
  }

  if (!best) {
    targetCtx.font = `${weight} 44px ${fontFamily}`;
    const lines = layoutLines(targetCtx, text, maxW);
    best = { size: 44, lines, lineH: 52, weight, fontFamily, padX, padY };
  }
  return best;
}

function findAlphaBBox(imgData, w, h, th) {
  const d = imgData.data;
  let minX = w,
    minY = h,
    maxX = -1,
    maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      const a = d[row + x * 4 + 3];
      if (a <= th) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  return { minX, minY, maxX, maxY };
}

function morphBinary(src, rw, rh, r, mode) {
  if (r <= 0) return src;
  const out = new Uint8Array(src.length);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      let v = mode === "erode" ? 1 : 0;
      for (let oy = -r; oy <= r; oy++) {
        const yy = y + oy;
        if (yy < 0 || yy >= rh) continue;
        const row = yy * rw;
        for (let ox = -r; ox <= r; ox++) {
          const xx = x + ox;
          if (xx < 0 || xx >= rw) continue;
          const s = src[row + xx];
          if (mode === "erode") v &= s;
          else v |= s;
          if (mode === "erode" && v === 0) break;
          if (mode !== "erode" && v === 1) break;
        }
        if (mode === "erode" && v === 0) break;
        if (mode !== "erode" && v === 1) break;
      }
      out[y * rw + x] = v;
    }
  }
  return out;
}

function directionalBlur01(src01, rw, rh, dx, dy, taps) {
  const out = new Float32Array(src01.length);
  const k = Math.max(1, taps | 0);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      let sum = 0;
      let wsum = 0;
      for (let t = -k; t <= k; t++) {
        const xx = Math.round(x + dx * t);
        const yy = Math.round(y + dy * t);
        if (xx < 0 || xx >= rw || yy < 0 || yy >= rh) continue;
        const wgt = 1 - Math.abs(t) / (k + 1);
        sum += src01[yy * rw + xx] * wgt;
        wsum += wgt;
      }
      out[y * rw + x] = wsum ? sum / wsum : src01[y * rw + x];
    }
  }
  return out;
}

function stylizeToCrispBW(style, seed, imgData, w, h) {
  const bbox = findAlphaBBox(imgData, w, h, 6);
  if (!bbox) return;
  const pad = 10;
  const x0 = clamp(bbox.minX - pad, 0, w - 1);
  const y0 = clamp(bbox.minY - pad, 0, h - 1);
  const x1 = clamp(bbox.maxX + pad, 0, w - 1);
  const y1 = clamp(bbox.maxY + pad, 0, h - 1);
  const rw = x1 - x0 + 1;
  const rh = y1 - y0 + 1;

  const d = imgData.data;
  const bin = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const yy = y0 + y;
    const row = yy * w * 4;
    for (let x = 0; x < rw; x++) {
      const xx = x0 + x;
      const a = d[row + xx * 4 + 3];
      bin[y * rw + x] = a > (style.alphaTh || 76) ? 1 : 0;
    }
  }

  const r = clamp(style.morphR || 1, 0, 2);
  let shaped = bin;
  shaped = morphBinary(shaped, rw, rh, r, "erode");
  shaped = morphBinary(shaped, rw, rh, r, "dilate");

  for (let y = 0; y < rh; y++) {
    const yy = y0 + y;
    const row = yy * w * 4;
    for (let x = 0; x < rw; x++) {
      const xx = x0 + x;
      const a = shaped[y * rw + x] ? 255 : 0;
      const idx = row + xx * 4;
      d[idx] = 0;
      d[idx + 1] = 0;
      d[idx + 2] = 0;
      d[idx + 3] = a;
    }
  }
}

function drawTextRow(style, text, seed, layout) {
  const w = targetCanvas.width;
  const h = targetCanvas.height;
  const chars = Array.from(text);
  const n = chars.length;
  const { size, weight, fontFamily, padX, padY } = layout;
  const maxW = w - padX * 2;
  const k = clamp(1 + style.expansion, 0.62, 1.48);
  const spread = clamp(style.spread || 1, 0.62, 1.48);
  const cell = maxW / (1 + (n - 1) * spread);
  const stepX = (cell * spread * (style.rowGap || 1)) / (k * 1.08);
  const rnd = mulberry32((seed ^ 0x7f4a7c15) >>> 0);
  const jitter = (style.charJitter || 0) * cell;
  const rotMax = style.charRotMax || 0;

  targetCtx.font = `${weight} ${size}px ${fontFamily}`;
  targetCtx.textBaseline = "middle";
  targetCtx.textAlign = "center";
  targetCtx.fillStyle = "#000";

  const centerX = w / 2;
  const centerY = h / 2;

  for (let i = 0; i < n; i++) {
    const u = i - (n - 1) / 2;
    const x = centerX + u * stepX + (rnd() - 0.5) * jitter;
    const wave = style.JP === "P" ? Math.sin(i * 1.25 + (seed % 31)) * cell * 0.06 : 0;
    const y = centerY + wave + (rnd() - 0.5) * jitter * (style.JP === "P" ? 0.8 : 0.2);
    const rot = (rnd() - 0.5) * rotMax;
    if (!rot && !jitter) {
      targetCtx.fillText(chars[i], x, y);
      continue;
    }
    targetCtx.save();
    targetCtx.translate(x, y);
    if (rot) targetCtx.rotate(rot);
    targetCtx.fillText(chars[i], 0, 0);
    targetCtx.restore();
  }
}

function renderTargetText(style, text, seed) {
  const w = targetCanvas.width;
  const h = targetCanvas.height;
  const k = clamp(1 + style.expansion, 0.62, 1.48);
  targetCtx.setTransform(1, 0, 0, 1, 0, 0);
  targetCtx.clearRect(0, 0, w, h);
  const rnd = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const ang = (rnd() - 0.5) * style.rotMax;
  const sh = (rnd() - 0.5) * style.shearMax;
  targetCtx.translate(w / 2, h / 2);
  targetCtx.rotate(ang);
  const sx = clamp(style.scaleX || 1, 0.72, 1.35);
  const sy = clamp(style.scaleY || 1, 0.78, 1.25);
  targetCtx.scale(k * sx, k * sy);
  targetCtx.transform(1, 0, sh, 1, 0, 0);
  targetCtx.translate(-w / 2, -h / 2);

  const layout = fitTextToCanvas(style, text, w, h);
  const { size, lines, lineH, weight, fontFamily } = layout;
  targetCtx.font = `${weight} ${size}px ${fontFamily}`;
  targetCtx.textBaseline = "top";
  targetCtx.textAlign = "center";
  targetCtx.fillStyle = "#000";

  const totalH = lines.length * lineH;
  let y = (h - totalH) / 2;

  const centerX = w / 2;
  if (lines.length === 1 && Array.from(lines[0]).length <= 4) {
    drawTextRow(style, lines[0], seed, layout);
  } else {
    for (let i = 0; i < lines.length; i++) {
      targetCtx.fillText(lines[i], centerX, y);
      y += lineH;
    }
  }

  targetCtx.setTransform(1, 0, 0, 1, 0, 0);
  const img = targetCtx.getImageData(0, 0, w, h);
  stylizeToCrispBW(style, seed, img, w, h);
  targetCtx.putImageData(img, 0, 0);
}

function buildPoints(style, text, seed) {
  renderTargetText(style, text, seed);

  const w = targetCanvas.width;
  const h = targetCanvas.height;
  const img = targetCtx.getImageData(0, 0, w, h);
  const d = img.data;
  const rnd = mulberry32(seed);

  const step = clamp(style.step, 1, 8);

  const pts = [];
  const th = style.threshold;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const a = d[(y * w + x) * 4 + 3];
      if (a < th) continue;
      if (rnd() < style.dropout) continue;
      pts.push({ x, y });
    }
  }

  const cx = w / 2;
  const cy = h / 2;
  if (style.order === "snake") {
    pts.sort((a, b) => a.y - b.y || a.x - b.x);
    const row = Math.max(2, Math.floor(step * 2));
    for (let i = 0; i < pts.length; ) {
      const y0 = pts[i].y;
      let j = i;
      while (j < pts.length && pts[j].y - y0 < row) j++;
      if (((Math.floor(y0 / row) | 0) & 1) === 1) {
        pts
          .slice(i, j)
          .sort((a, b) => b.x - a.x)
          .forEach((p, k) => (pts[i + k] = p));
      }
      i = j;
    }
  } else if (style.order === "radial_out" || style.order === "radial_in") {
    pts.sort((a, b) => {
      const ra = Math.hypot(a.x - cx, a.y - cy);
      const rb = Math.hypot(b.x - cx, b.y - cy);
      const da = style.order === "radial_out" ? ra - rb : rb - ra;
      if (da !== 0) return da;
      const aa = Math.atan2(a.y - cy, a.x - cx);
      const ab = Math.atan2(b.y - cy, b.x - cx);
      return aa - ab;
    });
  } else {
    for (let i = pts.length - 1; i > 0; i--) {
      const j = (rnd() * (i + 1)) | 0;
      const t = pts[i];
      pts[i] = pts[j];
      pts[j] = t;
    }
  }

  return pts;
}

function extractStrokes(points, style, seed) {
  const n = points.length;
  if (n === 0) return [];

  const rnd = mulberry32((seed ^ 0x27d4eb2f) >>> 0);
  const visited = new Uint8Array(n);
  let remaining = n;

  const w = targetCanvas.width;
  const h = targetCanvas.height;
  const cx = w / 2;
  const cy = h / 2;

  const searchR = clamp(style.step * 2.6 + style.radius * 2.2, 6, 22);
  const cellSize = Math.max(4, Math.floor(searchR));

  const buckets = new Map();
  const keyOf = (gx, gy) => (gx << 16) ^ gy;

  for (let i = 0; i < n; i++) {
    const p = points[i];
    const gx = (p.x / cellSize) | 0;
    const gy = (p.y / cellSize) | 0;
    const k = keyOf(gx, gy);
    const arr = buckets.get(k);
    if (arr) arr.push(i);
    else buckets.set(k, [i]);
  }

  const orderIdx = new Array(n);
  for (let i = 0; i < n; i++) orderIdx[i] = i;

  if (style.order === "radial_out" || style.order === "radial_in") {
    orderIdx.sort((ia, ib) => {
      const a = points[ia];
      const b = points[ib];
      const da = Math.hypot(a.x - cx, a.y - cy);
      const db = Math.hypot(b.x - cx, b.y - cy);
      return style.order === "radial_out" ? da - db : db - da;
    });
  } else if (style.JP === "J") {
    orderIdx.sort((ia, ib) => points[ia].y - points[ib].y || points[ia].x - points[ib].x);
  } else {
    for (let i = n - 1; i > 0; i--) {
      const j = (rnd() * (i + 1)) | 0;
      const t = orderIdx[i];
      orderIdx[i] = orderIdx[j];
      orderIdx[j] = t;
    }
  }

  let orderPtr = 0;
  const pickStart = () => {
    while (orderPtr < n && visited[orderIdx[orderPtr]]) orderPtr++;
    if (orderPtr >= n) return -1;
    return orderIdx[orderPtr++];
  };

  const strokes = [];
  const searchR2 = searchR * searchR;

  while (remaining > 0) {
    const s = pickStart();
    if (s < 0) break;

    const stroke = [];
    let curr = s;
    visited[curr] = 1;
    remaining--;
    stroke.push(points[curr]);

    let dirX = 0;
    let dirY = 0;
    let hasDir = false;

    while (true) {
      const p = points[curr];
      const gx = (p.x / cellSize) | 0;
      const gy = (p.y / cellSize) | 0;

      let best = -1;
      let bestScore = Infinity;

      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const arr = buckets.get(keyOf(gx + ox, gy + oy));
          if (!arr) continue;
          for (let k = 0; k < arr.length; k++) {
            const j = arr[k];
            if (visited[j]) continue;
            const q = points[j];
            const dx = q.x - p.x;
            const dy = q.y - p.y;
            const d2 = dx * dx + dy * dy;
            if (d2 > searchR2) continue;

            let score = d2;
            if (hasDir) {
              const len = Math.hypot(dx, dy) || 1;
              const ux = dx / len;
              const uy = dy / len;
              const dot = clamp(ux * dirX + uy * dirY, -1, 1);
              score += (1 - dot) * searchR2 * 0.65;
            }
            if (score < bestScore) {
              bestScore = score;
              best = j;
            }
          }
        }
      }

      if (best < 0) break;
      const q = points[best];
      const ndx = q.x - p.x;
      const ndy = q.y - p.y;
      const nlen = Math.hypot(ndx, ndy) || 1;
      dirX = ndx / nlen;
      dirY = ndy / nlen;
      hasDir = true;

      curr = best;
      visited[curr] = 1;
      remaining--;
      stroke.push(points[curr]);

      if (stroke.length > 5200) break;
    }

    strokes.push(stroke);
    if (strokes.length > 320) break;
  }

  if (style.JP === "P" && strokes.length > 1) {
    for (let i = strokes.length - 1; i > 0; i--) {
      const j = (rnd() * (i + 1)) | 0;
      const t = strokes[i];
      strokes[i] = strokes[j];
      strokes[j] = t;
    }
  }

  return strokes;
}

function buildPenPath(strokes, style, seed) {
  const rnd = mulberry32((seed ^ 0x165667b1) >>> 0);
  const spacing = clamp((style.radius + 0.8) * (style.TF === "T" ? 1.25 : 0.9), 1.1, 5.5);
  const out = [];
  const total = strokes.length;

  for (let s = 0; s < strokes.length; s++) {
    const stroke = strokes[s];
    if (!stroke || stroke.length === 0) continue;
    out.push({ x: stroke[0].x, y: stroke[0].y, lift: true, s, total });
    const pause = style.JP === "J" ? 3 : 6;
    for (let k = 0; k < pause; k++) out.push({ x: stroke[0].x, y: stroke[0].y, lift: true, s, total });

    for (let i = 1; i < stroke.length; i++) {
      const a = stroke[i - 1];
      const b = stroke[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy);
      const steps = Math.max(1, Math.ceil(dist / spacing));
      for (let t = 1; t <= steps; t++) {
        const u = t / steps;
        out.push({
          x: a.x + dx * u + (rnd() - 0.5) * style.jitterPx * 0.15,
          y: a.y + dy * u + (rnd() - 0.5) * style.jitterPx * 0.15,
          lift: false,
          s,
          total,
        });
      }
    }
  }

  return out;
}

function brushStamp(c, style, seed, prev, p, rnd) {
  if (style.skipProb && rnd() < style.skipProb * 0.35) return;

  const baseR = style.radius + (style.TF === "F" ? 1.1 : 0);
  const r = clamp(baseR * (0.85 + rnd() * 0.55), 0.9, 7);
  const j = style.jitterPx * (style.JP === "P" ? 0.55 : 0.25);
  const x = p.x + (rnd() - 0.5) * j;
  const y = p.y + (rnd() - 0.5) * j;

  c.fillStyle = "rgba(0, 0, 0, 0.92)";
  c.shadowColor = "rgba(0, 0, 0, 0.18)";
  c.shadowBlur = style.TF === "F" ? r * 0.35 : 0;

  if (style.TF === "T") {
    const ang = ((seed & 1023) / 1023) * Math.PI * 0.65 + (style.JP === "P" ? (rnd() - 0.5) * 0.35 : 0);
    c.save();
    c.translate(x, y);
    c.rotate(ang);
    c.fillRect(-r * 1.35, -r * 0.55, r * 2.7, r * 1.1);
    c.restore();
    return;
  }

  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fill();

  if (prev && style.TF === "F" && rnd() < 0.35) {
    c.globalAlpha = 0.7;
    c.beginPath();
    c.arc((x + prev.x) / 2, (y + prev.y) / 2, r * 0.9, 0, Math.PI * 2);
    c.fill();
    c.globalAlpha = 1;
  }
}

function makeGlobalTransform(style, seed, w, h) {
  const rnd = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const k = clamp(1 + style.expansion, 0.62, 1.48);
  const ang = (rnd() - 0.5) * style.rotMax;
  const sh = (rnd() - 0.5) * style.shearMax;
  const cx = w / 2;
  const cy = h / 2;
  const cos = Math.cos(ang);
  const sin = Math.sin(ang);

  return function (x, y) {
    const dx = x - cx;
    const dy = y - cy;
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    const sx = rx * k;
    const sy = ry * k;
    const tx = sx + sh * sy;
    const ty = sy;
    return { x: tx + cx, y: ty + cy };
  };
}

function sampleMedianToPoints(median, transform, style, rnd, strokeIndex, strokesTotal, spacingPx) {
  if (!median || median.length < 2) return [];
  const out = [];

  const first = transform(median[0][0], median[0][1]);
  out.push({ x: first.x, y: first.y, lift: true, s: strokeIndex, total: strokesTotal });
  const pause = style.JP === "J" ? 3 : 7;
  for (let k = 0; k < pause; k++) out.push({ x: first.x, y: first.y, lift: true, s: strokeIndex, total: strokesTotal });
  out.push({ x: first.x, y: first.y, lift: false, s: strokeIndex, total: strokesTotal });

  let acc = 0;
  for (let i = 1; i < median.length; i++) {
    const a0 = transform(median[i - 1][0], median[i - 1][1]);
    const b0 = transform(median[i][0], median[i][1]);
    const dx = b0.x - a0.x;
    const dy = b0.y - a0.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= 0.0001) continue;

    const ux = dx / dist;
    const uy = dy / dist;
    let remaining = dist;
    let px = a0.x;
    let py = a0.y;
    while (remaining > 0.0001) {
      const need = spacingPx - acc;
      if (need <= remaining) {
        px += ux * need;
        py += uy * need;
        out.push({
          x: px + (rnd() - 0.5) * style.jitterPx * 0.12,
          y: py + (rnd() - 0.5) * style.jitterPx * 0.12,
          lift: false,
          s: strokeIndex,
          total: strokesTotal,
        });
        remaining -= need;
        acc = 0;
      } else {
        acc += remaining;
        remaining = 0;
      }
    }
  }

  return out;
}

async function buildHanziWriterPenPath(text, style, seed, signal) {
  const chars = Array.from(String(text || ""));
  if (!chars.length) return null;

  const dataList = [];
  for (const ch of chars) {
    const data = await loadHanziData(ch, signal);
    if (!data) return null;
    dataList.push(data);
  }

  const w = inkCanvas.width;
  const h = inkCanvas.height;
  const padX = w * 0.08;
  const padY = h * 0.12;
  const maxW = w - padX * 2;
  const maxH = h - padY * 2;

  const n = chars.length;
  const cell = Math.min(maxH, maxW / n);
  const inner = cell * 0.9;
  const startX = (w - cell * n) / 2;
  const topY = (h - cell) / 2;

  const globalTf = makeGlobalTransform(style, seed, w, h);
  const rnd = mulberry32((seed ^ 0x243f6a88) >>> 0);
  const spacingPx = clamp((style.radius + 0.9) * (style.TF === "T" ? 1.6 : 1.05), 1.2, 6.5);

  let strokesTotal = 0;
  for (const d of dataList) strokesTotal += d.medians.length;
  if (!strokesTotal) return null;

  const points = [];
  let strokeIndex = 0;

  for (let i = 0; i < n; i++) {
    const d = dataList[i];
    const ox = startX + i * cell + (cell - inner) / 2;
    const oy = topY + (cell - inner) / 2;
    const s = inner / 1024;

    const localTf = (x, y) => globalTf(ox + x * s, oy + y * s);

    for (let si = 0; si < d.medians.length; si++) {
      const seg = sampleMedianToPoints(d.medians[si], localTf, style, rnd, strokeIndex, strokesTotal, spacingPx);
      for (let k = 0; k < seg.length; k++) points.push(seg[k]);
      strokeIndex++;
    }

    const tail = points.length ? points[points.length - 1] : null;
    if (tail) {
      const pause = 10;
      for (let k = 0; k < pause; k++) points.push({ x: tail.x, y: tail.y, lift: true, s: strokeIndex - 1, total: strokesTotal });
    }
  }

  return { points, strokesTotal };
}

function renderFrame(force) {
  if (!force && !state.running) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
  ctx.drawImage(paperCanvas, 0, 0);
  ctx.drawImage(inkCanvas, 0, 0);
}

function renderFinalFromPoints(style, seed, points) {
  const rnd = mulberry32((seed ^ 0x9d2c5680) >>> 0);
  let prev = null;
  inkCtx.save();
  inkCtx.globalCompositeOperation = "source-over";
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.lift) {
      prev = null;
      continue;
    }
    brushStamp(inkCtx, style, seed, prev, p, rnd);
    prev = p;
  }
  inkCtx.restore();
}

async function start() {
  cancelAnimationFrame(state.raf);
  state.running = false;
  state.paused = false;

  const mbti = el.mbti.value;
  let text =
    state.lang === "en" ? normalizeText(el.textZhFromEn.value) : normalizeText(el.text.value);
  if (state.lang === "en") {
    const en = normalizeText(el.textEn.value);
    if (!en && !text) {
      setStatus("Please enter text");
      return;
    }
    if (!text && en) {
      el.generate.disabled = true;
      setStatus("Translating…");
      try {
        text = await translateEnToZh(en);
        el.textZhFromEn.value = text;
      } catch {
        setStatus("Translation failed. You can edit the Chinese text manually.");
        el.generate.disabled = false;
        return;
      }
      el.generate.disabled = false;
    }
  }
  const v = validateFourChars(text, state.lang);
  if (!v.ok) {
    if (state.lang === "en" && normalizeChinese(text).length > 4) {
      setStatus("Translation too long. Edit to 1–4 Chinese characters.");
    } else {
      setStatus(v.message);
    }
    return;
  }
  text = v.text;
  if (state.lang === "zh") el.text.value = text;
  if (state.lang === "en") el.textZhFromEn.value = text;

  const style = styleFromMBTI(mbti);
  updateLegend(style);

  state.style = style;
  state.points = [];
  state.seed = hashString(mbti + "|" + text);
  state.renderText = text;
  state.penPrev = null;
  state.strokesTotal = 0;
  state.sps = 0;
  state.nMax = 0;
  state.lastFrameTs = 0;
  state.stampsBudget = 0;

  clearInk();
  setStatus(state.lang === "en" ? "Generating…" : "正在生成…");

  const seed = state.seed;
  const chars = Array.from(text);
  const dataByChar = new Map();
  try {
    const list = await Promise.all(chars.map((ch) => loadHanziData(ch)));
    for (let i = 0; i < chars.length; i++) dataByChar.set(chars[i], list[i]);
  } catch {
    for (let i = 0; i < chars.length; i++) dataByChar.set(chars[i], null);
  }

  const w = inkCanvas.width;
  const h = inkCanvas.height;

  inkCtx.setTransform(1, 0, 0, 1, 0, 0);
  inkCtx.clearRect(0, 0, w, h);

  const pad = w * 0.09;
  const maxW = w - pad * 2;
  const maxH = h - pad * 2;

  const n = chars.length;
  const spread = clamp(style.spread || 1, 0.62, 1.62);
  const rowGap = clamp(style.rowGap || 1, 0.85, 1.30);
  const kx = clamp(style.scaleX || 1, 0.78, 1.26);
  const ky = clamp(style.scaleY || 1, 0.82, 1.18);
  const maxKx = Math.max(1, kx);
  const cellW = maxW / (maxKx * (1 + (n - 1) * spread * rowGap));
  const cell = Math.min(cellW, maxH * 0.86);
  const gap = (cell * spread * rowGap * maxKx) / 1.12;

  const startX = w / 2 - ((n - 1) * gap) / 2 - (cell * maxKx) / 2;
  const baseY = h * 0.52;
  const rnd = mulberry32((seed ^ 0x243f6a88) >>> 0);

  for (let i = 0; i < n; i++) {
    const ch = chars[i];
    const data = dataByChar.get(ch);
    const freedom = style.JP === "P" ? 1 : 0;
    const abstract = style.NS === "N" ? 1 : 0;
    const jitter = (0.02 + 0.03 * abstract) * freedom * cell;
    const wave = freedom ? Math.sin(i * 1.1 + (seed % 17)) * cell * (style.waveAmp || 0.06) : 0;
    const rot = (rnd() - 0.5) * (style.rotChar || 0);

    const cx = startX + i * gap + (rnd() - 0.5) * jitter;
    const cy = baseY + wave + (rnd() - 0.5) * jitter * 0.35;

    inkCtx.save();
    inkCtx.translate(cx + (cell * maxKx) / 2, cy);
    if (rot) inkCtx.rotate(rot);
    inkCtx.scale(kx, ky);
    inkCtx.translate(-cell / 2, -cell / 2);
    if (data) {
      drawHanziChar(inkCtx, data, 0, 0, cell, seed ^ ((i + 1) * 0x9e3779b9), style);
    } else {
      renderTargetText(style, ch, seed ^ ((i + 1) * 0x9e3779b9));
      inkCtx.drawImage(targetCanvas, 0, 0, cell, cell);
    }
    inkCtx.restore();
  }

  renderFrame(true);

  el.reset.disabled = false;
  el.download.disabled = false;

  if (state.lang === "en") {
    setStatus(`Done: ${text}`);
  } else {
    setStatus(`已生成：${text}`);
  }
}

function reset() {
  cancelAnimationFrame(state.raf);
  state.running = false;
  state.paused = false;
  state.points = [];
  state.idx = 0;
  state.seed = 0;
  state.renderText = "";
  state.sps = 0;
  state.nMax = 0;
  state.penPrev = null;
  state.strokesTotal = 0;
  state.lastFrameTs = 0;
  state.stampsBudget = 0;

  clearInk();
  renderFrame(true);

  el.reset.disabled = true;
  el.download.disabled = true;
  setStatus(state.lang === "en" ? "Ready" : "就绪");
}

function download() {
  renderFrame(true);
  const a = document.createElement("a");
  const type = el.mbti.value;
  const name = state.renderText || "calligraphy";
  a.download = `${type}_${name}.png`;
  a.href = el.canvas.toDataURL("image/png");
  a.click();
}

el.generate.addEventListener("click", start);
el.reset.addEventListener("click", reset);
el.download.addEventListener("click", download);

el.langZh.addEventListener("click", () => setLang("zh"));
el.langEn.addEventListener("click", () => setLang("en"));

el.textEn?.addEventListener("input", async () => {
  if (state.lang !== "en") return;
  const en = normalizeText(el.textEn.value);
  if (!en) {
    el.textZhFromEn.value = "";
    return;
  }
  setStatus("Translating…");
  try {
    const zh = await translateEnToZh(en);
    const out = normalizeChinese(zh);
    if (out) el.textZhFromEn.value = out;
    if (out.length > 4) {
      setStatus("Translation too long. Edit to 1–4 Chinese characters.");
    } else {
      setStatus("Ready");
    }
  } catch {
    setStatus("Translation failed. You can edit the Chinese text manually.");
  }
});

window.addEventListener("resize", () => {
  resizeCanvases();
  if (state.renderText) start();
});

resizeCanvases();
try {
  const saved = localStorage.getItem("ac_lang");
  if (saved === "en" || saved === "zh") state.lang = saved;
} catch {}
setLang(state.lang);
setStatus(state.lang === "en" ? "Ready" : "就绪");
updateLegend(styleFromMBTI(el.mbti.value));
