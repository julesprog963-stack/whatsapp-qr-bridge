import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_PATH = path.join(__dirname, "config.json");
const AUTH_DIR = path.join(__dirname, "auth_info");
const PENDING_PATH = path.join(__dirname, "pending_menus.json");

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
const PORT = Number(config.port || 8078);
const API_TOKEN = String(config.apiToken || "").trim();
const ODOO_URL = String(
  config.odooUrl || "http://127.0.0.1:8069/pos_encargos/whatsapp/qr_reply"
).trim();
const COMPANY_NAME = String(config.companyName || "Mi Empresa").trim();
const RAW_COMPANY_LOGO = String(config.companyLogo || "").trim();
const LOGO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

function resolveCompanyLogo() {
  if (/^https?:\/\//i.test(RAW_COMPANY_LOGO)) {
    return { url: RAW_COMPANY_LOGO, file: null };
  }
  const candidate = RAW_COMPANY_LOGO || ["logo.png", "logo.svg", "logo.webp", "logo.jpg"].find((f) =>
    fs.existsSync(path.join(__dirname, f))
  );
  if (candidate) {
    const abs = path.resolve(__dirname, candidate);
    if (abs.startsWith(__dirname + path.sep) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const ext = path.extname(abs).toLowerCase();
      if (LOGO_MIME[ext]) {
        return { url: "/company-logo", file: abs, mime: LOGO_MIME[ext] };
      }
    }
  }
  return { url: "", file: null };
}

const COMPANY_LOGO = resolveCompanyLogo();

const MENU_SPECS = {
  complete: {
    options: { "1": "informed", "0": "talk_sales" },
    footer:
      "Responde con el número de tu opción:\n" +
      "1️⃣ Enterado, paso por ella\n" +
      "0️⃣ Hablar con un vendedor",
  },
  partial: {
    options: {
      "1": "partial_reorder",
      "2": "partial_close",
      "3": "partial_refund",
      "0": "talk_sales",
    },
    footer:
      "Responde con el número de tu opción:\n" +
      "1️⃣ Reencargar el faltante\n" +
      "2️⃣ Cerrar solo con lo recibido\n" +
      "3️⃣ Pasar a Devolución / Vale\n" +
      "0️⃣ Hablar con un vendedor",
  },
  missing: {
    options: {
      "1": "missing_reorder",
      "2": "missing_refund",
      "0": "talk_sales",
    },
    footer:
      "Responde con el número de tu opción:\n" +
      "1️⃣ Volver a encargar la pieza\n" +
      "2️⃣ Pasar a Devolución / Vale\n" +
      "0️⃣ Hablar con un vendedor",
  },
  wrong_item: {
    options: {
      "1": "missing_reorder",
      "2": "missing_refund",
      "0": "talk_sales",
    },
    footer:
      "Responde con el número de tu opción:\n" +
      "1️⃣ Reencargar la pieza correcta\n" +
      "2️⃣ Pasar a Devolución / Vale\n" +
      "0️⃣ Hablar con un vendedor",
  },
};

const MENU_RESEND_COOLDOWN_MS = 5 * 60 * 1000;

const COMPLETE_INFORMED_PHRASES = new Set([
  "ok",
  "oki",
  "okis",
  "okey",
  "okay",
  "va",
  "dale",
  "sale",
  "si",
  "sip",
  "sii",
  "si quiero",
  "si paso",
  "si paso por ella",
  "si paso por el",
  "si voy",
  "enterado",
  "enterada",
  "listo",
  "perfecto",
  "de acuerdo",
  "gracias",
  "muchas gracias",
  "paso por ella",
  "paso por el",
  "paso hoy",
  "paso manana",
  "paso mas tarde",
  "voy por ella",
  "voy por el",
  "ya voy",
  "ahi paso",
]);

const COMPLETE_BLOCKED_TERMS = [
  "cuando",
  "donde",
  "horario",
  "hora",
  "cuanto",
  "precio",
  "saldo",
  "direccion",
  "ubicacion",
  "abren",
  "cierran",
  "no puedo",
  "no quiero",
  "cancelar",
  "devolucion",
  "reembolso",
  "vale",
  "vendedor",
  "asesor",
  "ayuda",
];

function normalizeReplyText(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/^[¡!.,;:\s]+|[!.,;:\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isPureNumberReply(text) {
  return /^#?\d{1,2}\s*[.)-]?\s*$/.test(String(text || "").trim());
}

function matchesCompleteInformedPhrase(text) {
  const raw = String(text || "");
  if (raw.includes("?") || raw.includes("¿")) {
    return false;
  }
  const normalized = normalizeReplyText(raw);
  if (!normalized) {
    return false;
  }
  if (COMPLETE_BLOCKED_TERMS.some((term) => normalized.includes(term))) {
    return false;
  }
  return COMPLETE_INFORMED_PHRASES.has(normalized);
}

function updatePendingEntry(menus, pending, patch) {
  if (!menus || !pending) {
    return;
  }
  const updated = { ...pending, ...patch };
  if (updated.last10) {
    menus[`tel:${updated.last10}`] = updated;
  }
  if (updated.jid) {
    menus[`jid:${updated.jid}`] = updated;
  }
  savePendingMenus(menus);
}

let sock = null;
let connectionStatus = "starting";
let qrDataUrl = null;
let connectedUser = null;
let lastError = "";
let reconnectTimer = null;

const botSentIds = new Set();
const recentLogs = [];

function addLog(direction, detail, status = "ok") {
  recentLogs.unshift({
    at: new Date().toLocaleTimeString("es-MX", { hour12: false }),
    direction,
    detail: String(detail || "").slice(0, 180),
    status,
  });
  if (recentLogs.length > 30) {
    recentLogs.length = 30;
  }
}

function loadPendingMenus() {
  try {
    if (fs.existsSync(PENDING_PATH)) {
      return JSON.parse(fs.readFileSync(PENDING_PATH, "utf-8")) || {};
    }
  } catch {
    // ignore corrupt pending cache
  }
  return {};
}

function savePendingMenus(map) {
  const now = Date.now();
  const pruned = {};
  for (const [key, val] of Object.entries(map || {})) {
    if (val && (!val.expiresAt || val.expiresAt > now)) {
      pruned[key] = val;
    }
  }
  fs.writeFileSync(PENDING_PATH, JSON.stringify(pruned, null, 2), "utf-8");
}

function digitsOnly(phone) {
  return String(phone || "").replace(/\D+/g, "");
}

function last10Digits(phone) {
  const d = digitsOnly(phone);
  return d.length >= 10 ? d.slice(-10) : d;
}

function verifyBearer(authHeader) {
  if (!API_TOKEN || !authHeader) {
    return false;
  }
  const parts = String(authHeader).trim().split(/\s+/, 2);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer") {
    return false;
  }
  const a = Buffer.from(parts[1], "utf-8");
  const b = Buffer.from(API_TOKEN, "utf-8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

async function resolveWhatsAppJid(rawPhone) {
  const digits = digitsOnly(rawPhone);
  const last10 = last10Digits(digits);
  const candidates = [];
  if (last10.length === 10) {
    candidates.push(`521${last10}`, `52${last10}`);
  }
  if (digits && !candidates.includes(digits)) {
    candidates.push(digits);
  }
  if (!candidates.length) {
    throw new Error("Número de teléfono vacío o inválido.");
  }

  try {
    const results = await sock.onWhatsApp(...candidates);
    if (Array.isArray(results)) {
      const hit = results.find((r) => r && r.exists && r.jid);
      if (hit) {
        return hit.jid;
      }
    }
  } catch (err) {
    addLog("system", `onWhatsApp fallback para ${candidates[0]}: ${err.message}`, "warn");
  }
  return `${candidates[0]}@s.whatsapp.net`;
}

function extractMessageText(msg) {
  const m = msg?.message;
  if (!m) {
    return "";
  }
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  ).trim();
}

function resolveSenderInfo(msg) {
  const candidates = [
    msg?.key?.participantAlt,
    msg?.key?.remoteJidAlt,
    msg?.key?.participant,
    msg?.key?.remoteJid,
  ].filter(Boolean);
  const netJid = candidates.find((j) => j.endsWith("@s.whatsapp.net"));
  const chosen = netJid || msg?.key?.remoteJid || "";
  const rawUser = chosen.split("@")[0].split(":")[0];
  const digits = digitsOnly(rawUser);
  return {
    replyJid: netJid || msg?.key?.remoteJid || "",
    senderDigits: digits,
    last10: last10Digits(digits),
    altKeys: candidates,
  };
}

async function postToOdoo(payload) {
  const res = await fetch(ODOO_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { ok: false, raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${parsed.error || text}`);
  }
  return parsed;
}

async function sendEncargoMessage(payload) {
  if (!sock || connectionStatus !== "open") {
    throw new Error("WhatsApp QR no está conectado. Escanea el código en http://127.0.0.1:${PORT}.");
  }

  const rawPhone = payload.phone_e164 || payload.customer_phone || payload.phone || "";
  const baseMessage = String(payload.message || "").trim();
  if (!baseMessage) {
    throw new Error("El campo message está vacío.");
  }

  const outcome = String(payload.outcome_context || "").trim();
  const menuSpec = MENU_SPECS[outcome] || null;
  let fullMessage = baseMessage;
  if (menuSpec && !baseMessage.includes("Responde con el número")) {
    fullMessage = `${baseMessage}\n\n${menuSpec.footer}`;
  }

  const jid = await resolveWhatsAppJid(rawPhone);
  const sent = await sock.sendMessage(jid, { text: fullMessage });
  if (sent?.key?.id) {
    botSentIds.add(sent.key.id);
    if (botSentIds.size > 500) {
      const oldest = botSentIds.values().next().value;
      botSentIds.delete(oldest);
    }
  }

  if ((menuSpec || outcome === "seller_reply") && payload.line_id) {
    const menus = loadPendingMenus();
    const entry = {
      line_id: Number(payload.line_id),
      folio: String(payload.folio || ""),
      outcome_context: outcome,
      options: menuSpec?.options || {},
      footer: menuSpec?.footer || "",
      humanHandoff: outcome === "seller_reply",
      jid,
      last10: last10Digits(rawPhone),
      invalidAttempts: 0,
      lastMenuResentAt: 0,
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    };
    if (entry.last10) {
      menus[`tel:${entry.last10}`] = entry;
    }
    menus[`jid:${jid}`] = entry;
    savePendingMenus(menus);
  }

  addLog("outbound", `→ ${jid} (${payload.folio || "prueba"}): ${fullMessage.split("\n")[0]}`, "sent");
  return { ok: true, id: sent?.key?.id || "", jid, message: fullMessage };
}

async function handleInboundMessage(msg) {
  const msgId = msg?.key?.id || "";
  if (!msgId || botSentIds.has(msgId)) {
    return;
  }
  const remoteJid = msg?.key?.remoteJid || "";
  if (!remoteJid || remoteJid === "status@broadcast" || remoteJid.endsWith("@g.us")) {
    return;
  }

  const textBody = extractMessageText(msg);
  if (!textBody) {
    return;
  }

  const sender = resolveSenderInfo(msg);
  const ownLast10 = last10Digits(connectedUser?.id?.split(":")[0] || "");
  if (msg.key.fromMe && (!ownLast10 || sender.last10 !== ownLast10)) {
    return;
  }

  const menus = loadPendingMenus();
  const candidates = [
    sender.last10 && menus[`tel:${sender.last10}`],
    ...sender.altKeys.map((key) => menus[`jid:${key}`]),
  ].filter(Boolean);
  const now = Date.now();
  const pending = candidates.find((entry) => !entry.expiresAt || entry.expiresAt > now);
  const contextLineId = pending?.line_id ?? candidates[0]?.line_id;

  if (pending?.humanHandoff) {
    try {
      await postToOdoo({
        line_id: pending.line_id,
        sender: sender.senderDigits,
        text_body: textBody,
        message_id: msgId,
      });
      addLog("inbound", "Respuesta remitida a la conversación de WhatsApp en Odoo", "received");
    } catch (err) {
      addLog("odoo-error", `Error reenviando respuesta a Odoo: ${err.message}`, "error");
    }
    return;
  }

  const numMatch = textBody.match(/^(\d)(?:\s*[.)-]|\s.*)?$/);
  const digit = numMatch ? numMatch[1] : null;
  const wantsSeller =
    digit === "0" ||
    /^(vendedor|asesor|ayuda|hablar\b)/i.test(textBody.trim());

  if (wantsSeller) {
    addLog("inbound", `← ${sender.senderDigits} solicitó hablar con vendedor (${textBody})`, "received");
    try {
      const payload = {
        action_key: "talk_sales",
        button_title: textBody,
        sender: sender.senderDigits,
        message_id: msgId,
        text_body: textBody,
      };
      if (pending?.line_id) {
        payload.line_id = pending.line_id;
      }
      const result = await postToOdoo(payload);
      if (result.ok && result.line_id) {
        const entry = pending || {
          jid: sender.replyJid, last10: sender.last10,
          expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        };
        updatePendingEntry(loadPendingMenus(), entry, { humanHandoff: true, line_id: result.line_id });
      }
      if (result.ok && result.reply_text && sock && connectionStatus === "open") {
        const reply = await sock.sendMessage(sender.replyJid || pending?.jid, {
          text: result.reply_text,
        });
        if (reply?.key?.id) {
          botSentIds.add(reply.key.id);
        }
        addLog("outbound", `→ Confirmación vendedor Odoo: ${result.reply_text}`, "sent");
      }
    } catch (err) {
      addLog("odoo-error", `Error al notificar solicitud de vendedor a Odoo: ${err.message}`, "error");
    }
    return;
  }

  let matchedAction = null;
  let matchedMode = "";
  if (pending && digit && pending.options && pending.options[digit]) {
    matchedAction = pending.options[digit];
    matchedMode = `opción ${digit}`;
  } else if (
    pending &&
    pending.outcome_context === "complete" &&
    matchesCompleteInformedPhrase(textBody)
  ) {
    matchedAction = "informed";
    matchedMode = `frase natural "${textBody}"`;
  }

  if (matchedAction) {
    addLog("inbound", `← ${sender.senderDigits} eligió ${matchedMode} (${matchedAction})`, "received");
    try {
      const result = await postToOdoo({
        line_id: pending.line_id,
        action_key: matchedAction,
        button_title: textBody,
        sender: sender.senderDigits,
        message_id: msgId,
        text_body: textBody,
      });

      if (result.ok) {
        if (pending.last10) {
          delete menus[`tel:${pending.last10}`];
        }
        if (pending.jid) {
          delete menus[`jid:${pending.jid}`];
        }
        savePendingMenus(menus);

        if (result.reply_text && sock && connectionStatus === "open") {
          const reply = await sock.sendMessage(sender.replyJid || pending.jid, {
            text: result.reply_text,
          });
          if (reply?.key?.id) {
            botSentIds.add(reply.key.id);
          }
          addLog("outbound", `→ Confirmación Odoo: ${result.reply_text}`, "sent");
        }
      }
    } catch (err) {
      addLog("odoo-error", `Error al enviar opción a Odoo: ${err.message}`, "error");
    }
    return;
  }

  if (pending && isPureNumberReply(textBody)) {
    const attempts = (pending.invalidAttempts || 0) + 1;
    updatePendingEntry(menus, pending, { invalidAttempts: attempts });
    addLog(
      "inbound",
      `← ${sender.senderDigits} envió opción inválida "${textBody}" (intento ${attempts})`,
      "warn"
    );
    if (attempts < 2) {
      if (pending.footer && sock && connectionStatus === "open") {
        try {
          const invalidText = `La opción "${textBody}" no es válida para tu encargo ${pending.folio || ""}.\n\n${pending.footer}`;
          const sent = await sock.sendMessage(sender.replyJid || pending.jid, { text: invalidText });
          if (sent?.key?.id) {
            botSentIds.add(sent.key.id);
          }
          addLog(
            "outbound",
            `→ Aviso de opción inválida sin alertar vendedor (${pending.folio || "sin folio"})`,
            "sent"
          );
        } catch (err) {
          addLog("error", `Error enviando aviso de opción inválida: ${err.message}`, "error");
        }
      }
      return;
    }
  }

  if (sender.senderDigits) {
    addLog("inbound", `← ${sender.senderDigits}: ${textBody}`, "received");
    try {
      await postToOdoo({
        line_id: contextLineId,
        sender: sender.senderDigits,
        text_body: textBody,
        message_id: msgId,
      });
    } catch (err) {
      addLog("odoo-error", `Error reenviando texto a Odoo: ${err.message}`, "error");
    }
    if (pending && pending.footer && sock && connectionStatus === "open") {
      const now = Date.now();
      const canResend =
        !pending.lastMenuResentAt || now - pending.lastMenuResentAt >= MENU_RESEND_COOLDOWN_MS;
      if (canResend) {
        try {
          const resendText =
            `No reconocí esa opción para tu encargo ${pending.folio || ""}. ` +
            `Te reenvío las opciones disponibles:\n\n${pending.footer}`;
          const resend = await sock.sendMessage(sender.replyJid || pending.jid, { text: resendText });
          if (resend?.key?.id) {
            botSentIds.add(resend.key.id);
          }
          updatePendingEntry(menus, pending, { lastMenuResentAt: now });
          addLog("outbound", `→ Menú reenviado automáticamente (${pending.folio || "sin folio"})`, "sent");
        } catch (err) {
          addLog("error", `Error reenviando menú: ${err.message}`, "error");
        }
      } else {
        addLog(
          "system",
          `Reenvío de menú omitido por cooldown (${pending.folio || "sin folio"})`,
          "ok"
        );
      }
    }
  }
}

async function connectToWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  connectionStatus = "connecting";
  lastError = "";

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: [`Odoo ${COMPANY_NAME}`, "Chrome", "124.0"],
    printQRInTerminal: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      connectionStatus = "qr_ready";
      connectedUser = null;
      try {
        qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
      } catch (err) {
        lastError = err.message;
      }
      addLog("system", "Nuevo código QR generado. Escanéalo desde http://127.0.0.1:${PORT}", "qr");
    }

    if (connection === "open") {
      connectionStatus = "open";
      qrDataUrl = null;
      connectedUser = {
        id: sock.user?.id || "",
        name: sock.user?.name || "WhatsApp vinculado",
      };
      addLog("system", `WhatsApp conectado: ${connectedUser.name} (${connectedUser.id})`, "open");
    } else if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || "Desconectado";
      connectedUser = null;
      qrDataUrl = null;

      if (statusCode === DisconnectReason.loggedOut) {
        connectionStatus = "logged_out";
        lastError = "Sesión cerrada en WhatsApp. Generando nuevo QR...";
        addLog("system", lastError, "warn");
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        reconnectTimer = setTimeout(() => connectToWhatsApp().catch(console.error), 1000);
      } else {
        connectionStatus = "reconnecting";
        lastError = `Reconectando (${statusCode || errMsg})...`;
        addLog("system", lastError, "warn");
        reconnectTimer = setTimeout(() => connectToWhatsApp().catch(console.error), 3000);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") {
      return;
    }
    for (const msg of messages || []) {
      await handleInboundMessage(msg);
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error("Payload demasiado grande"));
      }
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, obj) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

const dashboard = fs.readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(dashboard);
    return;
  }

  if (req.method === "GET" && url.pathname === "/company-logo" && COMPANY_LOGO.file) {
    res.writeHead(200, { "Content-Type": COMPANY_LOGO.mime, "Cache-Control": "no-store" });
    fs.createReadStream(COMPANY_LOGO.file).pipe(res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/status") {
    sendJson(res, 200, {
      status: connectionStatus,
      qrDataUrl,
      user: connectedUser,
      lastError,
      logs: recentLogs,
      company: {
        name: COMPANY_NAME,
        logoUrl: COMPANY_LOGO.url,
      },
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/send") {
    if (!verifyBearer(req.headers.authorization)) {
      sendJson(res, 403, { ok: false, error: "Forbidden" });
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const result = await sendEncargoMessage(payload);
      sendJson(res, 200, result);
    } catch (err) {
      addLog("error", `Error POST /send: ${err.message}`, "error");
      sendJson(res, err.message.includes("no está conectado") ? 503 : 400, {
        ok: false,
        error: err.message,
      });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/test-send") {
    try {
      const payload = await readJsonBody(req);
      const result = await sendEncargoMessage({
        phone_e164: payload.phone,
        folio: "PRUEBA-QR",
        message: `✅ Prueba exitosa desde ${COMPANY_NAME} (Puente WhatsApp QR local).`,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/logout") {
    try {
      await sock?.logout();
    } catch {
      // ignore if already logged out
    }
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    qrDataUrl = null;
    connectedUser = null;
    connectToWhatsApp().catch(console.error);
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`WhatsApp QR Bridge listening at http://127.0.0.1:${PORT}`);
  connectToWhatsApp().catch((err) => {
    lastError = err.message;
    addLog("error", `Error inicializando WhatsApp: ${err.message}`, "error");
    console.error(err);
  });
});
