import { StarMark } from "./StarMark.jsx";
import ThemeToggle from "./ThemeToggle.jsx";
import { PremiumBadge } from "./PremiumHint.jsx";

const TABS = [
  { id: "dashboard", label: "Dashboard" },
  { id: "accounts", label: "Accounts" },
  { id: "transfer", label: "Transfer" },
  { id: "history", label: "History" },
  { id: "budgets", label: "Budgets" },
];
const PREMIUM_TAB = { id: "premium", label: "Premium", premium: true }; // Premium tools (analytics, goals, reports)
const UPGRADE_TAB = { id: "plan", label: "Go Premium", upgrade: true }; // plans and checkout

function initials(fullName) {
  return fullName
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}

export default function NavBar({ user, page, theme, onThemeToggle, onNavigate, onLogout }) {
  // The Admin tab is only a shortcut: the server refuses admin calls from anyone else.
  // Free users get a "Go Premium" tab to upgrade; Premium users and admins get the Premium tools,
  // and reach their plan from the badge next to their name.
  const tabs =
    user.role === "admin"
      ? [...TABS, PREMIUM_TAB, { id: "admin", label: "Admin" }]
      : user.plan === "premium"
        ? [...TABS, PREMIUM_TAB]
        : [...TABS, UPGRADE_TAB];
  return (
    <header className="navbar">
      <div className="navbar__inner">
        <button type="button" className="brand" onClick={() => onNavigate("dashboard")} aria-label="TuniBudget, go to the dashboard">
          <StarMark />
          <span className="brand__name">TuniBudget</span>
        </button>
        <nav className="tabs" aria-label="Main navigation">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={"tab" + (tab.premium ? " tab--premium" : "") + (tab.upgrade ? " tab--upgrade" : "")}
              aria-current={page === tab.id ? "page" : undefined}
              onClick={() => onNavigate(tab.id)}
            >
              {tab.label}
              {tab.premium && <span className="tab__spark" aria-hidden="true">✦</span>}
            </button>
          ))}
        </nav>
        <div className="who">
          <span className="avatar" aria-hidden="true">
            {initials(user.fullName)}
          </span>
          <span className="who__name">{user.fullName}</span>
          {user.plan === "premium" && (
            // Admin badge: opens the Admin page (users, payments, offers). Premium badge: opens My plan.
            <button
              type="button"
              className="premium-badge-button"
              onClick={() => onNavigate(user.role === "admin" ? "admin" : "plan")}
              aria-label={user.role === "admin" ? "Admin page" : "My plan"}
              title={user.role === "admin" ? "Admin page" : "My plan"}
            >
              <PremiumBadge label={user.role === "admin" ? "Admin" : "Premium"} />
            </button>
          )}
          <ThemeToggle theme={theme} onToggle={onThemeToggle} />
          <button type="button" className="link-button muted" onClick={onLogout} style={{ fontWeight: 500 }}>
            Log out
          </button>
        </div>
      </div>
    </header>
  );
}
