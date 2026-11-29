# Krust Pizza

Single-page ordering site for Krust Pizza: cheese, pepperoni and Hawaiian pizzas, each as Basic ($10) or Premium ($14), with a multi-pizza cart, pickup or delivery, and one card payment through Square.

The site is in `site/` and is served at https://krust-pizza.netlify.app/. The root `index.html` only forwards the old GitHub Pages address there.

**Ordering:** the cart is sent to a small Netlify function (`netlify/functions/checkout.mjs`), which creates one Square checkout page for the whole order. The Square access token is stored in Netlify environment variables (`SQUARE_ACCESS_TOKEN`), never in this repo. Prices are enforced in the function.

## Photo credits (Wikimedia Commons)
- Cheese: "Whole cheese pizza sliced into eight pieces inside a cardboard delivery box" by Oleg Yunakov, CC BY-SA 4.0
- Pepperoni: "Pizza Tradición Napolitana" by Rjcastillo, CC BY-SA 4.0
- Hawaiian: "Hawaiian pizza 1" by joefoodie, CC BY 2.0
- Top photo: "Homemade cheese pizza with pepperoni and salami" by Nenad Stojkovic, CC BY 2.0

## Order alerts
When Square reports a paid website order, `netlify/functions/square-webhook.mjs` emails the shop (via Resend) and sends a phone alert (via the ntfy app). It checks Square's signature, ignores payments that didn't come from the website, and alerts only once per payment. Settings are Netlify environment variables: `SQUARE_WEBHOOK_SIGNATURE_KEY`, `RESEND_API_KEY`, `ORDER_EMAIL`, `NTFY_TOPIC`.
