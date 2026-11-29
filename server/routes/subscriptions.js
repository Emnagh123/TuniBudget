// Subscription plans, the card checkout, renewal, cancellation and the user's own history.
//
// No real payment provider is connected (PAYMENT_MODE=test): the card is checked by server/card.js
// (number, expiry, CVC; test cards can be declined) and no money moves. Every payment record is
// marked testMode:true, so a real provider can replace the simulation later.
//
// Security rules:
//   - The price comes from the plan stored in the database, minus an offer found by the server
//     (server/offers.js). The browser only sends a planId, the card and an optional promo code.
//   - The card number and the CVC are checked in memory and thrown away: only the brand and the
//     last 4 digits are stored, like on a receipt.
//   - The payment, the subscription and its history event are written in one ACID transaction.
//   - An Idempotency-Key makes a double click charge once.
import express from "express";
import { collections, inTransaction } from "../db.js";
import { ApiError } from "../errors.js";
import { checkCard } from "../card.js";
import { claim, previousResponse, remember } from "../idempotency.js";
import { CODE_PATTERN, quote, useOffer } from "../offers.js";
import { audit } from "../security/audit.js";
import { moneyLimiter } from "../security/rateLimits.js";
import { newId, randomToken } from "../security/tokens.js";
import * as v from "../validate.js";
import { addDays, findPlan, publicPayment, publicPlan, subscriptionState } from "../subscriptions.js";
import { publicUser } from "./auth.js";

function eventRecord({ userId, subscriptionId, type, planId, actorId = null, details = {}, now }) {
  return { _id: newId("sev"), userId, subscriptionId, type, at: now, actorId, details: { planId, ...details } };
}

// "ramadan30 " -> "RAMADAN30". Empty means no code.
function promoCode(value) {
  if (value === undefined || value === null || value === "") return null;
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!CODE_PATTERN.test(code)) throw new ApiError("INVALID_PROMO", "This promo code is not valid for this plan.");
  return code;
}

async function activePlan(planIdValue) {
  const planId = v.id(planIdValue, { prefix: "plan", code: "PLAN_NOT_FOUND", message: "Choose a subscription plan." });
  const plan = await findPlan(planId);
  if (plan.active === false) throw new ApiError("PLAN_NOT_FOUND", "This subscription plan is not available.");
  return plan;
}

/** The active plans, each with the price after the automatic offer for this user (or for everyone). */
async function plansWithPrices(userId) {
  const plans = await collections.subscriptionPlans.find({ active: true }).sort({ sortOrder: 1, price: 1 }).toArray();
  const out = [];
  for (const plan of plans) {
    const q = await quote({ plan, userId });
    out.push({ ...publicPlan(plan), originalAmount: q.originalAmount, amount: q.amount, offer: q.offer, period: q.interval });
  }
  return out;
}

/** Before sign-up (no session): the prices with the offer for everyone, and promo code checks. */
export function publicSubscriptionRoutes(config) {
  const router = express.Router();
  router.get("/plans", async (req, res) => {
    res.json({ plans: await plansWithPrices(null), paymentMode: config.paymentMode });
  });
  router.get("/quote", async (req, res) => {
    const plan = await activePlan(req.query.planId);
    res.json(await quote({ plan, code: promoCode(req.query.code), userId: null }));
  });
  return router;
}

export function subscriptionRoutes(config) {
  const router = express.Router();

  router.get("/plans", async (req, res) => {
    res.json({ plans: await plansWithPrices(req.user._id), paymentMode: config.paymentMode });
  });

  // Checks a promo code and returns the price with it (shown before paying).
  router.get("/quote", async (req, res) => {
    const plan = await activePlan(req.query.planId);
    res.json(await quote({ plan, code: promoCode(req.query.code), userId: req.user._id }));
  });

  router.get("/me", async (req, res) => {
    const state = await subscriptionState(req.user._id);
    const [events, payments] = await Promise.all([
      collections.subscriptionEvents.find({ userId: req.user._id }).sort({ at: -1 }).limit(20).toArray(),
      collections.payments.find({ userId: req.user._id }).sort({ createdAt: -1, paidAt: -1 }).limit(50).toArray(),
    ]);
    res.json({
      ...state,
      paymentMode: config.paymentMode,
      history: events.map((event) => ({ _id: event._id, type: event.type, at: event.at, details: event.details || {} })),
      payments: payments.map(publicPayment),
    });
  });

  // Pays for a plan with a card. Without an active subscription it starts one; with one it extends
  // it from its end date (so paying early never loses days). Used by /checkout and /renew.
  async function pay(req, res) {
    if (config.paymentMode !== "test") throw new ApiError("PAYMENT_FAILED", "Payments are currently disabled.");
    const earlier = await previousResponse(req);
    if (earlier) return res.status(earlier.status).json(earlier.body);

    const body = v.onlyFields(req.body, ["planId", "card", "promoCode"]);
    const plan = await activePlan(body.planId);
    const code = promoCode(body.promoCode);
    const userId = req.user._id;
    if (req.user.role === "admin") throw new ApiError("VALIDATION_ERROR", "Admins already have every Premium feature.");

    const before = await subscriptionState(userId);
    if (before.subscription && before.subscription.status === "suspended") {
      throw new ApiError("FORBIDDEN", "This subscription was suspended by an administrator.");
    }
    const planned = await quote({ plan, code, userId }); // a bad code fails before the card is used

    let card;
    try {
      card = checkCard(body.card);
    } catch (err) {
      if (err.code === "PAYMENT_DECLINED") {
        // A refused payment is stored too, like a bank statement shows a declined attempt.
        const now = new Date();
        await collections.payments.insertOne({
          _id: newId("pay"),
          userId,
          subscriptionId: before.subscription ? before.subscription._id : null,
          planId: plan._id,
          planName: plan.name,
          interval: plan.interval,
          amount: planned.amount,
          originalAmount: planned.originalAmount,
          offer: planned.offer,
          currency: plan.currency || "TND",
          provider: "test",
          providerRef: "test_" + randomToken(6),
          status: "declined",
          reason: err.message,
          card: err.extra.card,
          testMode: true,
          paidAt: null,
          createdAt: now,
        });
        await audit(req, "payment_declined", { level: "warn", details: { planId: plan._id, last4: err.extra.card.last4 } });
      } else {
        await audit(req, "payment_invalid_card", { level: "info" });
      }
      throw err;
    }

    const result = await inTransaction(async (session) => {
      const key = await claim(req, session);
      const now = new Date();
      // The price and the subscription state are read again inside the transaction.
      const final = await quote({ plan, code, userId, session });
      if (final.offer) await useOffer(final.offer, session);
      const current = await collections.subscriptions.findOne(
        { userId, status: { $in: ["active", "cancelled"] }, expiresAt: { $gt: now } },
        { session, sort: { expiresAt: -1 } }
      );
      const latest = current || (await collections.subscriptions.findOne({ userId }, { session, sort: { createdAt: -1 } }));
      const extending = Boolean(current);
      const expiresAt = addDays(extending ? new Date(current.expiresAt) : now, plan.days);
      const subscriptionId = latest ? latest._id : newId("sub");

      const payment = {
        _id: newId("pay"),
        userId,
        subscriptionId,
        planId: plan._id,
        planName: plan.name,
        interval: plan.interval,
        amount: final.amount, // from the stored plan and offer, never from the browser
        originalAmount: final.originalAmount,
        offer: final.offer,
        currency: plan.currency || "TND",
        provider: "test",
        providerRef: "test_" + randomToken(6),
        status: "succeeded",
        card: { brand: card.brand, last4: card.last4 },
        holder: card.holder,
        testMode: true,
        periodEnd: expiresAt,
        paidAt: now,
        createdAt: now,
      };
      await collections.payments.insertOne(payment, { session });

      const fields = {
        planId: plan._id,
        planCode: plan.code,
        planName: plan.name,
        price: plan.price,
        currency: plan.currency || "TND",
        interval: plan.interval,
        days: plan.days,
        status: "active",
        expiresAt,
        autoRenew: true,
        cancelledAt: null,
        suspendedAt: null,
        lastPaymentId: payment._id,
        updatedAt: now,
      };
      if (latest) {
        await collections.subscriptions.updateOne(
          { _id: latest._id, userId },
          { $set: extending ? fields : { ...fields, startedAt: now } },
          { session }
        );
      } else {
        await collections.subscriptions.insertOne({ _id: subscriptionId, userId, startedAt: now, createdAt: now, ...fields }, { session });
      }
      await collections.subscriptionEvents.insertOne(
        eventRecord({
          userId,
          subscriptionId,
          type: extending ? "renewed" : "purchased",
          planId: plan._id,
          details: { paymentId: payment._id, expiresAt, testMode: true, offer: final.offer && final.offer.name },
          now,
        }),
        { session }
      );
      const response = { status: extending ? 200 : 201, body: { payment: publicPayment(payment) } };
      await remember(key, response, session);
      return { response, extending };
    });

    await audit(req, result.extending ? "subscription_renewed" : "subscription_purchased", {
      details: { planId: plan._id, amount: result.response.body.payment.amount, testMode: true },
    });
    const state = await subscriptionState(userId);
    const user = await publicUser({ ...req.user, isPremium: state.isPremium });
    res.status(result.response.status).json({ ...state, ...result.response.body, user });
  }

  router.post("/checkout", moneyLimiter, pay);
  router.post("/renew", moneyLimiter, pay);

  // Cancellation stops the renewal: premium access remains until expiresAt, then expires by itself.
  router.post("/cancel", async (req, res) => {
    const state = await subscriptionState(req.user._id);
    if (!state.isPremium) throw new ApiError("SUBSCRIPTION_NOT_FOUND", "You do not have an active subscription.");
    if (state.subscription.status === "cancelled") {
      throw new ApiError("VALIDATION_ERROR", "This subscription is already cancelled.");
    }
    const now = new Date();
    await collections.subscriptions.updateOne(
      { _id: state.subscription._id, userId: req.user._id, status: "active" },
      { $set: { status: "cancelled", autoRenew: false, cancelledAt: now, updatedAt: now } }
    );
    await collections.subscriptionEvents.insertOne(
      eventRecord({
        userId: req.user._id,
        subscriptionId: state.subscription._id,
        type: "cancelled",
        planId: state.subscription.planId,
        details: { accessUntil: state.subscription.expiresAt },
        now,
      })
    );
    await audit(req, "subscription_cancelled", { level: "warn" });
    const next = await subscriptionState(req.user._id);
    res.json({ ...next, user: await publicUser({ ...req.user, isPremium: next.isPremium }) });
  });

  return router;
}
