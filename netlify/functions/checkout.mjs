// Turns the site's cart into one Square checkout page.
// The Square access token lives in Netlify's environment variables, never in this repo.
const SQUARE = "https://connect.squareup.com/v2";
const VERSION = "2025-01-23";
const SITE = "https://achrafdayoubwork.github.io/krust-pizza/";
const ALLOWED_ORIGINS = ["https://achrafdayoubwork.github.io"];

// Prices are set here so a customer can't change them in the browser.
const PIZZAS = { cheese: "Cheese", pepperoni: "Pepperoni", hawaiian: "Hawaiian" };
const TIERS = { basic: { name: "Basic", cents: 1000 }, premium: { name: "Premium", cents: 1400 } };

// Each pizza's own ingredients; "extra" is the add-on price in cents, leaving one off is free.
const ING = {
  sauce: { name: "Tomato sauce", cents: 50 },
  mozzarella: { name: "Mozzarella", cents: 150 },
  pepperoni: { name: "Pepperoni", cents: 200 },
  ham: { name: "Ham", cents: 200 },
  pineapple: { name: "Pineapple", cents: 150 },
};
const PIZZA_INGS = { cheese: ["sauce", "mozzarella"], pepperoni: ["sauce", "mozzarella", "pepperoni"], hawaiian: ["sauce", "mozzarella", "ham", "pineapple"] };
const has = (obj, key) => typeof key === "string" && Object.hasOwn(obj, key);

// No orders before opening day (midnight Pacific time).
const OPENS_AT = Date.parse("2027-01-04T00:00:00-08:00");

let location; // cached between calls

function cors(req) {
  const origin = req.headers.get("origin") || "";
  const self = new URL(req.url).origin;
  const ok = ALLOWED_ORIGINS.includes(origin) || origin === self;
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

async function square(path, token, body) {
  const res = await fetch(SQUARE + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Square-Version": VERSION, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: res.ok, data: await res.json().catch(() => ({})) };
}

const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

export default async (req) => {
  const headers = { ...cors(req), "Content-Type": "application/json" };
  const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { error: "Use POST." });

  if (Date.now() < OPENS_AT) return reply(403, { error: "Online ordering opens Monday, January 4, 2027." });

  const token = process.env.SQUARE_ACCESS_TOKEN;
  if (!token) return reply(500, { error: "Online payment isn't set up yet." });

  let input;
  try { input = await req.json(); } catch { return reply(400, { error: "Couldn't read the order." }); }

  const items = Array.isArray(input.items) ? input.items.slice(0, 20) : [];
  const lines = [];
  for (const it of items) {
    const qty = Number(it.qty);
    if (!it || !has(PIZZAS, it.id) || !has(TIERS, it.tier) || !Number.isInteger(qty) || qty < 1 || qty > 20) return reply(400, { error: "One of the pizzas in the order isn't valid." });
    const mods = it.mods && typeof it.mods === "object" && !Array.isArray(it.mods) ? it.mods : {};
    const allowed = PIZZA_INGS[it.id];
    for (const [k, v] of Object.entries(mods)) {
      if (!allowed.includes(k) || (v !== "extra" && v !== "none")) return reply(400, { error: "One of the topping choices isn't valid." });
    }
    const line = { name: `${PIZZAS[it.id]} pizza (${TIERS[it.tier].name})`, quantity: String(qty), base_price_money: { amount: TIERS[it.tier].cents, currency: "USD" } };
    const modifiers = allowed.filter((k) => mods[k]).map((k) => mods[k] === "extra"
      ? { name: "Extra " + ING[k].name.toLowerCase(), base_price_money: { amount: ING[k].cents, currency: "USD" } }
      : { name: "No " + ING[k].name.toLowerCase(), base_price_money: { amount: 0, currency: "USD" } });
    if (modifiers.length) line.modifiers = modifiers;
    lines.push(line);
  }
  if (!lines.length) return reply(400, { error: "Your order is empty." });

  const delivery = input.mode === "delivery";
  const name = clean(input.name, 80), phone = clean(input.phone, 30), address = clean(input.address, 200), notes = clean(input.notes, 300);
  if (!name || phone.replace(/\D/g, "").length < 7) return reply(400, { error: "Enter your name and phone number." });
  if (delivery && address.length < 5) return reply(400, { error: "Enter the delivery address." });

  if (!location) {
    const r = await square("/locations", token);
    location = (r.data.locations || []).find((l) => l.status === "ACTIVE");
    if (!location) return reply(502, { error: "Online payment isn't available right now." });
  }
  const currency = location.currency || "USD";
  lines.forEach((l) => { l.base_price_money.currency = currency; (l.modifiers || []).forEach((m) => (m.base_price_money.currency = currency)); });

  const note = [delivery ? "DELIVERY" : "PICKUP", name, phone, delivery ? address : "", notes].filter(Boolean).join(" | ").slice(0, 500);
  const recipient = { display_name: name, phone_number: phone };
  const fulfillment = delivery
    ? { type: "DELIVERY", delivery_details: { recipient: { ...recipient, address: { address_line_1: address } }, schedule_type: "ASAP", prep_time_duration: "PT40M", note: notes || undefined } }
    : { type: "PICKUP", pickup_details: { recipient, schedule_type: "ASAP", prep_time_duration: "PT20M", note: notes || undefined } };

  const build = (withFulfillment) => ({
    idempotency_key: crypto.randomUUID(),
    order: { location_id: location.id, line_items: lines, ...(withFulfillment ? { fulfillments: [fulfillment] } : {}) },
    checkout_options: { redirect_url: SITE + "?paid=1" },
    payment_note: note,
  });

  // Square is strict about phone and address formats in fulfillments; if it rejects them,
  // fall back to a plain order. The customer's details are always in the payment note.
  let r = await square("/online-checkout/payment-links", token, build(true));
  if (!r.ok) r = await square("/online-checkout/payment-links", token, build(false));
  if (!r.ok || !r.data.payment_link) {
    console.error("Square error", JSON.stringify(r.data.errors || r.data));
    return reply(502, { error: "We couldn't start the payment. Please try again or call the shop." });
  }
  const order = ((r.data.related_resources || {}).orders || [])[0];
  return reply(200, { url: r.data.payment_link.url || r.data.payment_link.long_url, total: order && order.total_money ? order.total_money.amount : undefined });
};

export const config = { path: "/api/checkout" };
