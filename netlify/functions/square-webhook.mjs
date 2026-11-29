// Square calls this when a payment changes. When a website order is paid,
// it emails the shop and sends a phone alert through ntfy.
// Secrets live in Netlify environment variables, never in this repo:
//   SQUARE_ACCESS_TOKEN, SQUARE_WEBHOOK_SIGNATURE_KEY, RESEND_API_KEY, ORDER_EMAIL, NTFY_TOPIC
import { createHmac, timingSafeEqual } from "node:crypto";
import { getStore } from "@netlify/blobs";

const SQUARE = "https://connect.squareup.com/v2";
const VERSION = "2025-01-23";
// Square signs each call using the subscription URL; accept the current address and the old one.
const WEBHOOK_URLS = ["https://krust-pizza.netlify.app/api/square-webhook", "https://krust-pizza-orders.netlify.app/api/square-webhook"];

const ok = (msg) => new Response(msg || "ok", { status: 200 });

function signatureValid(body, signature, key) {
  if (!signature || !key) return false;
  const b = Buffer.from(signature);
  return WEBHOOK_URLS.some((url) => {
    const a = Buffer.from(createHmac("sha256", key).update(url + body).digest("base64"));
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

const dollars = (m) => (m && typeof m.amount === "number" ? "$" + (m.amount / 100).toFixed(2) : "");
const escapeHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function getOrder(orderId, token) {
  if (!orderId || !token) return null;
  const res = await fetch(`${SQUARE}/orders/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: "Bearer " + token, "Square-Version": VERSION },
  });
  if (!res.ok) return null;
  return (await res.json()).order || null;
}

// The checkout function writes "PICKUP | name | phone | address | notes" into the payment note.
function parseNote(note) {
  const parts = String(note || "").split(" | ");
  const mode = parts[0] === "DELIVERY" ? "DELIVERY" : parts[0] === "PICKUP" ? "PICKUP" : "";
  if (!mode) return null;
  const [, name = "", phone = "", ...rest] = parts;
  const address = mode === "DELIVERY" ? rest.shift() || "" : "";
  return { mode, name, phone, address, notes: rest.join(" | ") };
}

function buildMessage(payment, order, info) {
  const items = (order && order.line_items ? order.line_items : []).map((l) => ({
    text: `${l.quantity} × ${l.name}`,
    mods: (l.modifiers || []).map((m) => m.name),
    total: dollars(l.total_money),
  }));
  const total = dollars(payment.amount_money);
  const how = info.mode === "DELIVERY" ? "Delivery" : "Pickup";

  const lines = [
    `${how} order · ${total}`,
    `${info.name} · ${info.phone}`,
    info.mode === "DELIVERY" ? `Deliver to: ${info.address}` : "",
    "",
    ...(items.length ? items.map((i) => i.text + (i.mods.length ? ` (${i.mods.join(", ")})` : "")) : ["(Open Square to see the pizzas)"]),
    info.notes ? `\nNotes: ${info.notes}` : "",
  ].filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== ""));
  const text = lines.join("\n").trim();

  const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1d1612">
  <h2 style="margin:0 0 4px;color:#d22a1e">New ${how.toLowerCase()} order · ${escapeHtml(total)}</h2>
  <p style="margin:0 0 12px"><b>${escapeHtml(info.name)}</b> · <a href="tel:${escapeHtml(info.phone)}">${escapeHtml(info.phone)}</a>${info.mode === "DELIVERY" ? `<br>Deliver to: <b>${escapeHtml(info.address)}</b>` : ""}</p>
  <table style="border-collapse:collapse;width:100%;max-width:480px">${items.map((i) => `
    <tr><td style="padding:6px 0;border-top:1px solid #eadfd4"><b>${escapeHtml(i.text)}</b>${i.mods.length ? `<br><span style="color:#6b5d53">${escapeHtml(i.mods.join(", "))}</span>` : ""}</td>
    <td style="padding:6px 0;border-top:1px solid #eadfd4;text-align:right;vertical-align:top">${escapeHtml(i.total)}</td></tr>`).join("") || `<tr><td>Open Square to see the pizzas.</td></tr>`}
    <tr><td style="padding:8px 0;border-top:2px solid #1d1612"><b>Total paid</b></td><td style="padding:8px 0;border-top:2px solid #1d1612;text-align:right"><b>${escapeHtml(total)}</b></td></tr>
  </table>
  ${info.notes ? `<p style="margin:12px 0 0"><b>Notes:</b> ${escapeHtml(info.notes)}</p>` : ""}
  <p style="margin:16px 0 0;color:#6b5d53;font-size:13px">Paid on Square · payment ${escapeHtml(payment.id)}</p>
</div>`;

  return { subject: `New ${how.toLowerCase()} order: ${info.name} · ${total}`, text, html, title: `Krust Pizza: ${how} order ${total}` };
}

async function sendEmail(msg) {
  const key = process.env.RESEND_API_KEY, to = process.env.ORDER_EMAIL;
  if (!key || !to) return "skipped";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "Krust Pizza Orders <onboarding@resend.dev>", to: to.split(",").map((s) => s.trim()).filter(Boolean), subject: msg.subject, text: msg.text, html: msg.html }),
  });
  if (!res.ok) throw new Error("email " + res.status + " " + (await res.text()).slice(0, 200));
  return "sent";
}

async function sendPush(msg) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) return "skipped";
  const res = await fetch("https://ntfy.sh/" + encodeURIComponent(topic), {
    method: "POST",
    headers: { Title: msg.title, Priority: "high", Tags: "pizza" },
    body: msg.text,
  });
  if (!res.ok) throw new Error("push " + res.status);
  return "sent";
}

export default async (req) => {
  if (req.method !== "POST") return new Response("Use POST.", { status: 405 });
  const body = await req.text();
  if (!signatureValid(body, req.headers.get("x-square-hmacsha256-signature"), process.env.SQUARE_WEBHOOK_SIGNATURE_KEY)) {
    return new Response("Bad signature", { status: 403 });
  }

  let event;
  try { event = JSON.parse(body); } catch { return ok("ignored"); }
  const payment = event && event.data && event.data.object && event.data.object.payment;
  if (!payment || payment.status !== "COMPLETED") return ok("ignored");

  // Only orders placed through the website (the checkout function writes the note).
  const info = parseNote(payment.note);
  if (!info) return ok("not a website order");

  // Square can send the same payment more than once; alert only once per payment.
  const sent = getStore({ name: "order-alerts", consistency: "strong" });
  if (await sent.get(payment.id)) return ok("already sent");

  const order = await getOrder(payment.order_id, process.env.SQUARE_ACCESS_TOKEN);
  const msg = buildMessage(payment, order, info);
  const results = await Promise.allSettled([sendEmail(msg), sendPush(msg)]);
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length === results.length) {
    console.error("Order alert failed", failed.map((f) => String(f.reason)));
    return new Response("Alert failed", { status: 500 }); // Square will retry
  }
  failed.forEach((f) => console.error("Order alert partly failed", String(f.reason)));
  await sent.set(payment.id, new Date().toISOString());
  return ok("alerted");
};

export const config = { path: "/api/square-webhook" };
