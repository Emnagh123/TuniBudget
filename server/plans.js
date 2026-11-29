// What each plan allows. This file is the single source of truth for the free-plan limits: the
// routes enforce them on the server, and the browser only shows them (a hidden button is not a
// security check). Whether a user is Premium comes from the subscriptions collection
// (server/subscriptions.js); requireAuth stores it on req.user.isPremium for every request.
//
//   free     the default for every new account
//   premium  an active subscription (prices and durations are the admin-editable plans)
//   admins get every Premium feature without paying.

const PERKS = {
  free: {
    maxOpenAccounts: 3,
    historyMonths: 3, // the current month and the 2 before it
    budgetsAnyMonth: false,
    copyBudgets: false,
    csvExport: false,
    chartDays: [30, 90],
  },
  premium: {
    maxOpenAccounts: 100, // "unlimited" for a person, with a technical ceiling
    historyMonths: null, // no limit
    budgetsAnyMonth: true,
    copyBudgets: true,
    csvExport: true,
    chartDays: [30, 90, 365],
  },
};

/** "premium" for admins and users with an active subscription, otherwise "free". */
export function planOf(user) {
  if (!user) return "free";
  return user.role === "admin" || user.isPremium ? "premium" : "free";
}

export function perksOf(user) {
  return PERKS[planOf(user)];
}

/** First day of the oldest month a free user may see, e.g. Sep 1 when today is in November. */
export function historyStart(perks, now = new Date()) {
  if (!perks.historyMonths) return null;
  return new Date(now.getFullYear(), now.getMonth() - (perks.historyMonths - 1), 1);
}

export function monthKeyOf(date = new Date()) {
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
}
