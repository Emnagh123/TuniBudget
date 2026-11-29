// Admin routes: security monitoring and user support. Mounted behind requireAuth + requireAdmin,
// so they need a logged-in admin (role read from the database) and, optionally, an allowed IP.
// Every admin action is written to the security log. Admins never see password hashes.
import express from "express";
import { collections } from "../db.js";
import { ApiError } from "../errors.js";
import { audit } from "../security/audit.js";
import { endAllSessions } from "../security/sessions.js";
import { newId, sha256 } from "../security/tokens.js";
import * as v from "../validate.js";
import { planOf } from "../plans.js";
import { CODE_PATTERN } from "../offers.js";
import {
  ACTIVE_STATUSES,
  PAID_STATUSES as PAID,
  addDays,
  expireDueSubscriptions,
  publicPayment,
  publicPlan,
  publicSubscription,
  validatePlanInput,
} from "../subscriptions.js";

function publicAdminOffer(o) {
  return {
    _id: o._id,
    name: o.name,
    code: o.code,
    percentOff: o.percentOff,
    intervals: o.intervals,
    startsAt: o.startsAt,
    endsAt: o.endsAt,
    maxUses: o.maxUses,
    uses: o.uses,
    active: o.active,
    target: o.targetEmail || null,
    createdAt: o.createdAt,
  };
}

const LEVELS = ["info", "warn", "alert"];

export function adminRoutes() {
  const router = express.Router();

  // Counts of security events over the last 24 hours, and the latest alerts.
  router.get("/security-summary", async (req, res) => {
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const [byEvent, alerts, activeSessions] = await Promise.all([
      collections.auditLogs.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: "$event", count: { $sum: 1 } } }, { $sort: { count: -1 } }]).toArray(),
      collections.auditLogs.find({ level: "alert" }).sort({ at: -1 }).limit(20).toArray(),
      collections.sessions.countDocuments({ expiresAt: { $gt: new Date() } }),
    ]);
    res.json({ since, events: byEvent.map((e) => ({ event: e._id, count: e.count })), alerts, activeSessions });
  });

  router.get("/audit-logs", async (req, res) => {
    const filter = {};
    if (req.query.level) filter.level = v.oneOf(req.query.level, LEVELS, "Unknown level.");
    if (req.query.event) {
      if (typeof req.query.event !== "string" || !/^[a-z_]{3,40}$/.test(req.query.event)) throw new ApiError("VALIDATION_ERROR", "Unknown event.");
      filter.event = req.query.event;
    }
    const page = v.intParam(req.query.page, { fallback: 1, min: 1, max: 10000 });
    const limit = v.intParam(req.query.limit, { fallback: 50, min: 1, max: 200 });
    const items = await collections.auditLogs.find(filter).sort({ at: -1 }).skip((page - 1) * limit).limit(limit).toArray();
    res.json({ items, page, limit });
  });

  router.get("/users", async (req, res) => {
    const users = await collections.users
      .find({}, { projection: { passwordHash: 0 } })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();
    // Payment summary per user: how many paid / declined, total paid, last payment.
    const sums = await collections.payments
      .aggregate([
        {
          $group: {
            _id: "$userId",
            paidCount: { $sum: { $cond: [{ $in: ["$status", PAID] }, 1, 0] } },
            declinedCount: { $sum: { $cond: [{ $in: ["$status", PAID] }, 0, 1] } },
            paidTotal: { $sum: { $cond: [{ $in: ["$status", PAID] }, "$amount", 0] } },
            lastPaymentAt: { $max: "$createdAt" },
          },
        },
      ])
      .toArray();
    const byUser = Object.fromEntries(sums.map((s) => [s._id, s]));
    const none = { paidCount: 0, declinedCount: 0, paidTotal: 0, lastPaymentAt: null };
    // The running subscription of each user (Premium comes from the subscriptions collection).
    await expireDueSubscriptions();
    const running = await collections.subscriptions
      .find({ status: { $in: ACTIVE_STATUSES }, expiresAt: { $gt: new Date() } }, { projection: { userId: 1, expiresAt: 1, status: 1 } })
      .toArray();
    const subByUser = Object.fromEntries(running.map((s) => [s.userId, s]));
    res.json(
      users.map((u) => {
        const { _id, ...billing } = byUser[u._id] || { _id: null, ...none };
        const sub = subByUser[u._id];
        return { ...u, plan: planOf({ ...u, isPremium: Boolean(sub) }), premiumUntil: sub ? sub.expiresAt : null, subscriptionStatus: sub ? sub.status : null, billing };
      })
    );
  });

  // ----- Discounts and special offers -----
  router.get("/offers", async (req, res) => {
    const offers = await collections.offers.find({}).sort({ createdAt: -1 }).limit(200).toArray();
    res.json(offers.map(publicAdminOffer));
  });

  // Creates an offer: a promo code, or an automatic discount for everyone or for one user (by email).
  router.post("/offers", async (req, res) => {
    const body = v.onlyFields(req.body, ["name", "code", "percentOff", "intervals", "endsAt", "maxUses", "targetEmail"]);
    const name = v.text(body.name, { min: 3, max: 50, message: "Give the offer a name (3 to 50 characters)." });
    let code = null;
    if (body.code !== undefined && body.code !== null && body.code !== "") {
      code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
      if (!CODE_PATTERN.test(code)) throw new ApiError("VALIDATION_ERROR", "A promo code uses 3 to 20 letters or digits, without spaces.");
    }
    const percentOff = body.percentOff;
    if (!Number.isInteger(percentOff) || percentOff < 1 || percentOff > 100) {
      throw new ApiError("VALIDATION_ERROR", "The discount must be a whole number from 1 to 100 %.");
    }
    const intervals = Array.isArray(body.intervals) ? [...new Set(body.intervals)] : [];
    if (intervals.length === 0 || intervals.some((i) => !["monthly", "yearly"].includes(i))) {
      throw new ApiError("VALIDATION_ERROR", "Choose monthly, yearly or both.");
    }
    const endDay = v.optionalDay(body.endsAt);
    const endsAt = endDay ? new Date(endDay + "T23:59:59") : null;
    if (endsAt && endsAt < new Date()) throw new ApiError("VALIDATION_ERROR", "The end date is already past.");
    let maxUses = null;
    if (body.maxUses !== undefined && body.maxUses !== null && body.maxUses !== "") {
      if (!Number.isInteger(body.maxUses) || body.maxUses < 1 || body.maxUses > 1000000) {
        throw new ApiError("VALIDATION_ERROR", "The number of uses must be a whole number from 1.");
      }
      maxUses = body.maxUses;
    }
    let userId = null;
    let targetEmail = null;
    if (body.targetEmail) {
      targetEmail = v.email(body.targetEmail);
      const target = await collections.users.findOne({ email: targetEmail }, { projection: { _id: 1 } });
      if (!target) throw new ApiError("VALIDATION_ERROR", "No user has this email.");
      userId = target._id;
    }
    if (code && (await collections.offers.findOne({ code }))) throw new ApiError("VALIDATION_ERROR", "This promo code already exists.");

    const offer = {
      _id: newId("off"),
      name,
      code,
      percentOff,
      intervals,
      startsAt: new Date(),
      endsAt,
      maxUses,
      uses: 0,
      userId,
      targetEmail,
      active: true,
      createdAt: new Date(),
      createdBy: req.user._id,
    };
    await collections.offers.insertOne(offer);
    await audit(req, "admin_created_offer", { level: "warn", details: { offerId: offer._id, code, percentOff, targetEmail } });
    res.status(201).json(publicAdminOffer(offer));
  });

  // Pauses or restarts an offer.
  router.post("/offers/:offerId/active", async (req, res) => {
    const offerId = v.id(req.params.offerId, { prefix: "off", code: "NOT_FOUND", message: "This offer does not exist." });
    const body = v.onlyFields(req.body, ["active"]);
    const active = v.bool(body.active);
    const offer = await collections.offers.findOneAndUpdate({ _id: offerId }, { $set: { active } }, { returnDocument: "after" });
    if (!offer) throw new ApiError("NOT_FOUND", "This offer does not exist.");
    await audit(req, active ? "admin_started_offer" : "admin_paused_offer", { level: "warn", details: { offerId } });
    res.json(publicAdminOffer(offer));
  });

  // Every payment (paid and declined), newest first, with the payer's name and email.
  router.get("/payments", async (req, res) => {
    const payments = await collections.payments.find({}).sort({ createdAt: -1 }).limit(200).toArray();
    const ids = [...new Set(payments.map((p) => p.userId))];
    const users = await collections.users.find({ _id: { $in: ids } }, { projection: { fullName: 1, email: 1 } }).toArray();
    const byId = Object.fromEntries(users.map((u) => [u._id, u]));
    const paidTotal = payments.filter((p) => PAID.includes(p.status) && Number.isSafeInteger(p.amount)).reduce((sum, p) => sum + p.amount, 0);
    res.json({
      paidTotal,
      items: payments.map((p) => ({ ...publicPayment(p), userId: p.userId, user: byId[p.userId] ? { fullName: byId[p.userId].fullName, email: byId[p.userId].email } : null })),
    });
  });

  // Logs a user out of every device (for example after a suspected account takeover).
  router.post("/users/:userId/revoke-sessions", async (req, res) => {
    const userId = v.id(req.params.userId, { prefix: "usr", code: "NOT_FOUND", message: "This user does not exist." });
    const closed = await endAllSessions(userId);
    await audit(req, "admin_revoked_sessions", { level: "warn", details: { targetUserId: userId, sessionsClosed: closed } });
    res.json({ sessionsClosed: closed });
  });

  // Blocks or unblocks a user. A disabled user cannot log in and all their sessions end.
  router.post("/users/:userId/disable", async (req, res) => {
    const userId = v.id(req.params.userId, { prefix: "usr", code: "NOT_FOUND", message: "This user does not exist." });
    const body = v.onlyFields(req.body, ["disabled"]);
    const disabled = v.bool(body.disabled);
    if (userId === req.user._id) throw new ApiError("VALIDATION_ERROR", "You cannot disable your own account.");
    const result = await collections.users.updateOne({ _id: userId }, { $set: { disabled } });
    if (result.matchedCount === 0) throw new ApiError("NOT_FOUND", "This user does not exist.");
    if (disabled) await endAllSessions(userId);
    await audit(req, disabled ? "admin_disabled_user" : "admin_enabled_user", { level: "warn", details: { targetUserId: userId } });
    res.json({ _id: userId, disabled });
  });

  // Lifts a login lock (5 failed attempts) for one email.
  router.post("/unlock-login", async (req, res) => {
    const body = v.onlyFields(req.body, ["email"]);
    const mail = v.email(body.email);
    await collections.loginThrottle.deleteOne({ _id: sha256(mail) });
    await audit(req, "admin_unlocked_login", { level: "warn" });
    res.json({ unlocked: true });
  });

  // ---------- subscription statistics and management ----------

  router.get("/subscriptions/stats", async (req, res) => {
    await expireDueSubscriptions();
    const now = new Date();
    const soon = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const monthAgo = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
    const activeFilter = { status: { $in: ACTIVE_STATUSES }, expiresAt: { $gt: now } };

    const [totalUsers, admins, premiumUserIds, active, cancelled, suspended, expired, expiringSoon, revenue, recentRevenue, byPlan] =
      await Promise.all([
        collections.users.countDocuments(),
        collections.users.countDocuments({ role: "admin" }),
        collections.subscriptions.distinct("userId", activeFilter),
        collections.subscriptions.countDocuments(activeFilter),
        collections.subscriptions.countDocuments({ status: "cancelled", expiresAt: { $gt: now } }),
        collections.subscriptions.countDocuments({ status: "suspended" }),
        collections.subscriptions.countDocuments({ status: "expired" }),
        collections.subscriptions.countDocuments({ status: { $in: ACTIVE_STATUSES }, expiresAt: { $gt: now, $lte: soon } }),
        collections.payments.aggregate([{ $match: { status: { $in: PAID } } }, { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }]).toArray(),
        collections.payments.aggregate([{ $match: { status: { $in: PAID }, paidAt: { $gte: monthAgo } } }, { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }]).toArray(),
        collections.payments
          .aggregate([
            { $match: { status: { $in: PAID } } },
            { $group: { _id: "$planId", total: { $sum: "$amount" }, count: { $sum: 1 } } },
            { $sort: { total: -1 } },
          ])
          .toArray(),
      ]);

    const plans = await collections.subscriptionPlans.find({}).toArray();
    const planNames = Object.fromEntries(plans.map((plan) => [plan._id, plan.name]));
    const recentPayments = await collections.payments.find({ status: { $in: PAID } }).sort({ paidAt: -1 }).limit(10).toArray();
    const userIds = [...new Set(recentPayments.map((payment) => payment.userId))];
    const users = await collections.users.find({ _id: { $in: userIds } }, { projection: { fullName: 1, email: 1 } }).toArray();
    const userNames = Object.fromEntries(users.map((user) => [user._id, user]));

    res.json({
      users: { total: totalUsers, admins, premium: premiumUserIds.length, free: totalUsers - admins - premiumUserIds.length },
      subscriptions: { active, cancelled, suspended, expired, expiringSoon },
      revenue: {
        total: (revenue[0] && revenue[0].total) || 0,
        payments: (revenue[0] && revenue[0].count) || 0,
        last30Days: (recentRevenue[0] && recentRevenue[0].total) || 0,
        last30DaysPayments: (recentRevenue[0] && recentRevenue[0].count) || 0,
        byPlan: byPlan.map((row) => ({ planId: row._id, planName: planNames[row._id] || row._id, total: row.total, count: row.count })),
      },
      recentPayments: recentPayments.map((payment) => ({
        _id: payment._id,
        amount: payment.amount,
        currency: payment.currency,
        planId: payment.planId,
        planName: planNames[payment.planId] || payment.planId,
        testMode: Boolean(payment.testMode),
        paidAt: payment.paidAt,
        user: userNames[payment.userId] || { fullName: "Unknown", email: "" },
      })),
    });
  });

  router.get("/subscriptions", async (req, res) => {
    await expireDueSubscriptions();
    const status = req.query.status ? v.oneOf(req.query.status, ["active", "cancelled", "suspended", "expired"], "Unknown status.") : "";
    const page = v.intParam(req.query.page, { fallback: 1, min: 1, max: 10000 });
    const limit = v.intParam(req.query.limit, { fallback: 100, min: 1, max: 200 });
    const filter = status ? { status } : {};
    const total = await collections.subscriptions.countDocuments(filter);
    const subscriptions = await collections.subscriptions
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray();
    const userIds = [...new Set(subscriptions.map((subscription) => subscription.userId))];
    const planIds = [...new Set(subscriptions.map((subscription) => subscription.planId))];
    const [users, plans] = await Promise.all([
      collections.users.find({ _id: { $in: userIds } }, { projection: { fullName: 1, email: 1, role: 1 } }).toArray(),
      collections.subscriptionPlans.find({ _id: { $in: planIds } }).toArray(),
    ]);
    const userById = Object.fromEntries(users.map((user) => [user._id, user]));
    const planById = Object.fromEntries(plans.map((plan) => [plan._id, plan]));
    res.json({
      items: subscriptions.map((subscription) => ({
        ...publicSubscription(subscription, planById[subscription.planId]),
        user: userById[subscription.userId] || { fullName: "Unknown", email: "", role: "user" },
      })),
      total,
      page,
      limit,
    });
  });

  router.post("/subscriptions/:subscriptionId/suspend", async (req, res) => {
    const subscriptionId = v.id(req.params.subscriptionId, { prefix: "sub", code: "SUBSCRIPTION_NOT_FOUND", message: "This subscription does not exist." });
    const now = new Date();
    const subscription = await collections.subscriptions.findOneAndUpdate(
      { _id: subscriptionId },
      { $set: { status: "suspended", suspendedAt: now, updatedAt: now } },
      { returnDocument: "after" }
    );
    if (!subscription) throw new ApiError("SUBSCRIPTION_NOT_FOUND", "This subscription does not exist.");
    await collections.subscriptionEvents.insertOne({
      _id: newId("sev"),
      userId: subscription.userId,
      subscriptionId,
      type: "admin_suspended",
      at: now,
      actorId: req.user._id,
      details: { planId: subscription.planId },
    });
    await audit(req, "admin_suspended_subscription", { level: "warn", details: { targetUserId: subscription.userId } });
    res.json(publicSubscription(subscription));
  });

  router.post("/subscriptions/:subscriptionId/activate", async (req, res) => {
    const subscriptionId = v.id(req.params.subscriptionId, { prefix: "sub", code: "SUBSCRIPTION_NOT_FOUND", message: "This subscription does not exist." });
    const subscription = await collections.subscriptions.findOne({ _id: subscriptionId });
    if (!subscription) throw new ApiError("SUBSCRIPTION_NOT_FOUND", "This subscription does not exist.");
    const plan = await collections.subscriptionPlans.findOne({ _id: subscription.planId });
    const now = new Date();
    const expiresAt = subscription.expiresAt > now ? subscription.expiresAt : addDays(now, plan ? plan.days : subscription.days || 30);
    const updated = await collections.subscriptions.findOneAndUpdate(
      { _id: subscriptionId },
      { $set: { status: "active", expiresAt, autoRenew: true, cancelledAt: null, suspendedAt: null, updatedAt: now } },
      { returnDocument: "after" }
    );
    await collections.subscriptionEvents.insertOne({
      _id: newId("sev"),
      userId: subscription.userId,
      subscriptionId,
      type: "admin_activated",
      at: now,
      actorId: req.user._id,
      details: { planId: subscription.planId, expiresAt },
    });
    await audit(req, "admin_activated_subscription", { level: "warn", details: { targetUserId: subscription.userId } });
    res.json(publicSubscription(updated, plan));
  });

  router.post("/subscriptions/:subscriptionId/deactivate", async (req, res) => {
    const subscriptionId = v.id(req.params.subscriptionId, { prefix: "sub", code: "SUBSCRIPTION_NOT_FOUND", message: "This subscription does not exist." });
    const now = new Date();
    const subscription = await collections.subscriptions.findOneAndUpdate(
      { _id: subscriptionId },
      { $set: { status: "expired", expiresAt: now, autoRenew: false, updatedAt: now } },
      { returnDocument: "after" }
    );
    if (!subscription) throw new ApiError("SUBSCRIPTION_NOT_FOUND", "This subscription does not exist.");
    await collections.subscriptionEvents.insertOne({
      _id: newId("sev"),
      userId: subscription.userId,
      subscriptionId,
      type: "admin_deactivated",
      at: now,
      actorId: req.user._id,
      details: { planId: subscription.planId },
    });
    await audit(req, "admin_deactivated_subscription", { level: "warn", details: { targetUserId: subscription.userId } });
    res.json(publicSubscription(subscription));
  });

  // Gives a user a subscription without a payment (support gesture, demo, refund compensation).
  router.post("/users/:userId/subscription", async (req, res) => {
    const userId = v.id(req.params.userId, { prefix: "usr", code: "NOT_FOUND", message: "This user does not exist." });
    const body = v.onlyFields(req.body, ["planId"]);
    const planId = v.id(body.planId, { prefix: "plan", code: "PLAN_NOT_FOUND", message: "Choose a subscription plan." });
    const [user, plan] = await Promise.all([
      collections.users.findOne({ _id: userId }),
      collections.subscriptionPlans.findOne({ _id: planId }),
    ]);
    if (!user) throw new ApiError("NOT_FOUND", "This user does not exist.");
    if (!plan) throw new ApiError("PLAN_NOT_FOUND", "This subscription plan does not exist.");
    const now = new Date();
    const latest = await collections.subscriptions.findOne({ userId }, { sort: { createdAt: -1 } });
    const fields = {
      planId: plan._id,
      planCode: plan.code,
      planName: plan.name,
      price: plan.price,
      currency: plan.currency || "TND",
      interval: plan.interval,
      days: plan.days,
      status: "active",
      startedAt: now,
      expiresAt: addDays(now, plan.days),
      autoRenew: false,
      cancelledAt: null,
      suspendedAt: null,
      updatedAt: now,
    };
    let subscription;
    if (latest) {
      subscription = await collections.subscriptions.findOneAndUpdate({ _id: latest._id }, { $set: fields }, { returnDocument: "after" });
    } else {
      subscription = { _id: newId("sub"), userId, createdAt: now, ...fields };
      await collections.subscriptions.insertOne(subscription);
    }
    await collections.subscriptionEvents.insertOne({
      _id: newId("sev"),
      userId,
      subscriptionId: subscription._id,
      type: "admin_granted",
      at: now,
      actorId: req.user._id,
      details: { planId: plan._id, expiresAt: fields.expiresAt },
    });
    await audit(req, "admin_granted_subscription", { level: "warn", details: { targetUserId: userId, planId: plan._id } });
    res.json(publicSubscription(subscription, plan));
  });

  router.get("/plans", async (req, res) => {
    const plans = await collections.subscriptionPlans.find({}).sort({ sortOrder: 1, price: 1 }).toArray();
    res.json(plans.map(publicPlan));
  });

  router.post("/plans", async (req, res) => {
    const data = validatePlanInput(req.body);
    if (await collections.subscriptionPlans.findOne({ code: data.code })) {
      throw new ApiError("VALIDATION_ERROR", "A plan with this code already exists.");
    }
    const now = new Date();
    const plan = {
      _id: newId("plan"),
      currency: "TND",
      description: "",
      badge: "",
      active: true,
      sortOrder: 0,
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    await collections.subscriptionPlans.insertOne(plan);
    await audit(req, "admin_created_plan", { level: "warn", details: { planId: plan._id } });
    res.status(201).json(publicPlan(plan));
  });

  router.patch("/plans/:planId", async (req, res) => {
    const planId = v.id(req.params.planId, { prefix: "plan", code: "PLAN_NOT_FOUND", message: "This plan does not exist." });
    const data = validatePlanInput(req.body, { partial: true });
    if (Object.keys(data).length === 0) throw new ApiError("VALIDATION_ERROR", "Nothing to change.");
    if (data.code) {
      const other = await collections.subscriptionPlans.findOne({ code: data.code, _id: { $ne: planId } });
      if (other) throw new ApiError("VALIDATION_ERROR", "A plan with this code already exists.");
    }
    const plan = await collections.subscriptionPlans.findOneAndUpdate(
      { _id: planId },
      { $set: { ...data, updatedAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!plan) throw new ApiError("PLAN_NOT_FOUND", "This plan does not exist.");
    await audit(req, "admin_updated_plan", { level: "warn", details: { planId } });
    res.json(publicPlan(plan));
  });

  return router;
}
