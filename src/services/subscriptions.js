// Plans, the card checkout, renewal and cancellation. The server decides the price (the stored
// plan minus any offer) and checks the card; this file only sends the plan, the card fields and
// the promo code. Before sign-up (no session yet) the public routes are used: loggedIn: false.
import { request } from "./api.js";

/** Active plans with their price after the automatic offer, and the payment mode. */
export function getSubscriptionPlans({ loggedIn = true } = {}) {
  return request("GET", loggedIn ? "/subscriptions/plans" : "/subscriptions/public/plans");
}

/** Checks a promo code for a plan: { amount, originalAmount, offer } or an INVALID_PROMO error. */
export function getQuote({ planId, code = "", loggedIn = true }) {
  return request("GET", loggedIn ? "/subscriptions/quote" : "/subscriptions/public/quote", { query: { planId, code } });
}

/** The logged-in user's subscription, payments and subscription events. */
export function getMySubscription() {
  return request("GET", "/subscriptions/me");
}

/**
 * Pays for a plan with a card. Starts Premium, or extends the running subscription.
 * card: { number, expMonth, expYear, cvc, holder }.
 */
export function checkout({ planId, card, promoCode = "" }) {
  return request("POST", "/subscriptions/checkout", { body: { planId, card, ...(promoCode ? { promoCode } : {}) }, idempotent: true });
}

/** Same as checkout, for a running subscription (kept as its own route for clarity). */
export function renewSubscription({ planId, card, promoCode = "" }) {
  return request("POST", "/subscriptions/renew", { body: { planId, card, ...(promoCode ? { promoCode } : {}) }, idempotent: true });
}

export function cancelSubscription() {
  return request("POST", "/subscriptions/cancel");
}
