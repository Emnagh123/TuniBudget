// The payment pieces shared by the sign-up form and the Premium pages, laid out like the checkout of
// a streaming service: the chosen plan with a "Change" link, the card, a promo code and the terms.
//   Checkout       the whole payment block (controlled: the page keeps its value)
//   PaymentResult  the "Payment successful" / "Payment failed" screen
// The plans and their prices come from the server (admins can edit them). The server checks the
// card and decides the price, with any discount; nothing here is trusted by it.
import { useEffect, useState } from "react";
import { getQuote, getSubscriptionPlans } from "../services/index.js";
import Icon from "./Icon.jsx";
import { formatDayYear } from "../utils/dates.js";
import { formatTnd } from "../utils/money.js";

export const EMPTY_CARD = { holder: "", number: "", expiry: "", cvc: "" };
export const EMPTY_CHECKOUT = { planId: "", card: EMPTY_CARD, promo: null }; // promo: { code, percentOff, name }

const PER = { month: "month", year: "year" };
const INTERVAL_LABEL = { monthly: "Premium monthly", yearly: "Premium yearly" };

// "4242424242424242" -> "4242 4242 4242 4242" while typing.
function groupDigits(value) {
  return value.replace(/\D/g, "").slice(0, 19).replace(/(\d{4})(?=\d)/g, "$1 ");
}
// Expiry typed or pasted as MM/YY: the "/" appears by itself after the month, a month written with
// one digit ("5", "1/30") becomes "05" / "01", and Backspace deletes normally. `deleting` comes
// from the browser (Backspace / Delete), so fast typing and pasting work too.
export function formatExpiry(next, deleting = false) {
  const text = next.replace(/[^\d/]/g, "");
  const slash = text.indexOf("/");
  let month;
  let year;
  if (slash >= 0) {
    month = text.slice(0, slash).replace(/\//g, "");
    year = text.slice(slash + 1).replace(/\//g, "");
    if (month.length === 1) month = "0" + month;
  } else if (/^[2-9]/.test(text)) {
    month = "0" + text[0]; // no month starts with 2 to 9
    year = text.slice(1);
  } else {
    month = text.slice(0, 2);
    year = text.slice(2);
  }
  month = month.slice(0, 2);
  year = year.slice(0, 2);
  if (year) return month + "/" + year;
  return month.length === 2 && (!deleting || slash >= 0) ? month + "/" : month;
}

/** A message when a complete MM/YY can't be right (bad month, or already past), else "". */
export function expiryProblem(expiry, now = new Date()) {
  const match = /^(\d{2})\/(\d{2})$/.exec(expiry);
  if (!match) return "";
  const month = Number(match[1]);
  const year = 2000 + Number(match[2]);
  if (month < 1 || month > 12) return "The month must be from 01 to 12.";
  if (new Date(year, month, 0, 23, 59, 59) < now) return "This card expired in " + match[1] + "/" + year + ". Check the date on your card.";
  return "";
}
function brandOf(number) {
  const digits = number.replace(/\D/g, "");
  if (/^9788/.test(digits)) return "edinar";
  if (/^4/.test(digits)) return "visa";
  if (/^(5[1-5]|2[2-7])/.test(digits)) return "mastercard";
  return "";
}

/** What the API expects: { holder, number, expMonth, expYear, cvc }. */
export function cardPayload(card) {
  const [expMonth = "", expYear = ""] = card.expiry.split("/");
  return { holder: card.holder, number: card.number, expMonth, expYear, cvc: card.cvc };
}

/** True when every card box has something in it (the server does the real checks). */
export function cardFilled(card) {
  return Boolean(card.holder.trim() && card.number.trim() && card.expiry.trim() && card.cvc.trim());
}

/** The yearly plan with a badge if there is one, otherwise the first plan. */
export function defaultPlanId(plans) {
  const pick = plans.find((p) => p.badge) || plans.find((p) => p.interval === "year") || plans[0];
  return pick ? pick._id : "";
}

/**
 * The chosen plan with the price to show: the promo code wins over the automatic offer.
 * Same rounding as the server (server/offers.js).
 */
export function priceFor(plans, value) {
  const plan = plans.find((p) => p._id === value.planId) || plans[0];
  if (!plan) return null;
  if (value.promo) {
    return { ...plan, amount: Math.max(0, Math.round((plan.originalAmount * (100 - value.promo.percentOff)) / 100)), offer: value.promo };
  }
  return plan;
}

function CardLogos({ active }) {
  return (
    <div className="card-logos" aria-label="Accepted cards: Visa, Mastercard, e-DINAR">
      {[
        ["visa", "VISA"],
        ["mastercard", "Mastercard"],
        ["edinar", "e-DINAR"],
      ].map(([id, label]) => (
        <span key={id} className={"card-logo card-logo--" + id + (active && active !== id ? " card-logo--dim" : "")} aria-hidden="true">
          {label}
        </span>
      ))}
    </div>
  );
}

/**
 * The checkout block. value: { planId, card, promo }; onChange(nextValue).
 * loggedIn: false before sign-up (uses the public price list).
 * onPlans: receives the loaded plans, so the page can show the total on its button.
 */
export function Checkout({ value, onChange, loggedIn = true, idPrefix = "card", step = null, onPlans }) {
  const [plans, setPlans] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [changing, setChanging] = useState(false);
  const [promoOpen, setPromoOpen] = useState(false);
  const [promoInput, setPromoInput] = useState("");
  const [promoError, setPromoError] = useState("");
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getSubscriptionPlans({ loggedIn })
      .then((res) => {
        if (cancelled) return;
        setPlans(res.plans);
        if (onPlans) onPlans(res.plans);
        if (!res.plans.some((p) => p._id === value.planId)) onChange({ ...value, planId: defaultPlanId(res.plans), promo: null });
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [loggedIn]);

  if (loadError) {
    return (
      <p className="form-error" role="alert">
        <Icon name="warning" />
        {loadError}
      </p>
    );
  }
  if (!plans) return <p className="muted">Loading the plans…</p>;
  if (plans.length === 0) return <p className="muted">No plan is available right now.</p>;

  const setCard = (field, v) => onChange({ ...value, card: { ...value.card, [field]: v } });
  const shown = priceFor(plans, value);
  const brand = brandOf(value.card.number);
  const per = PER[shown.interval] || shown.days + " days";

  async function applyPromo(code, planId = value.planId) {
    setPromoError("");
    setChecking(true);
    try {
      const q = await getQuote({ planId, code, loggedIn });
      onChange({ ...value, planId, promo: { code: q.offer.code, percentOff: q.offer.percentOff, name: q.offer.name } });
      setPromoOpen(false);
      setPromoInput("");
    } catch (err) {
      setPromoError(err.message);
      if (planId !== value.planId) onChange({ ...value, planId, promo: null });
    } finally {
      setChecking(false);
    }
  }

  function choosePlan(planId) {
    setChanging(false);
    if (value.promo) applyPromo(value.promo.code, planId); // the code may only cover some plans
    else onChange({ ...value, planId });
  }

  return (
    <div className="checkout">
      {step && <p className="checkout__step">{step}</p>}
      <h3 className="checkout__title">Set up your credit or debit card</h3>
      <CardLogos active={brand} />

      <div className="card-fields">
        <label className="field" htmlFor={idPrefix + "-number"}>
          Card number
          <span className="card-number">
            <input
              id={idPrefix + "-number"}
              className="input num"
              inputMode="numeric"
              autoComplete="cc-number"
              value={value.card.number}
              onChange={(e) => setCard("number", groupDigits(e.target.value))}
              placeholder="1234 5678 9012 3456"
            />
            <Icon name="lock" size={14} />
          </span>
        </label>
        <div className="card-fields__row">
          <label className="field" htmlFor={idPrefix + "-exp"}>
            Expiration date
            <input id={idPrefix + "-exp"} className="input num" inputMode="numeric" autoComplete="cc-exp" value={value.card.expiry} onChange={(e) => setCard("expiry", formatExpiry(e.target.value, String(e.nativeEvent.inputType || "").startsWith("delete")))} placeholder="MM/YY" aria-invalid={expiryProblem(value.card.expiry) ? "true" : "false"} maxLength={5} />
            {expiryProblem(value.card.expiry) && <span className="field-error">{expiryProblem(value.card.expiry)}</span>}
          </label>
          <label className="field" htmlFor={idPrefix + "-cvc"}>
            CVV
            <input
              id={idPrefix + "-cvc"}
              className="input num"
              inputMode="numeric"
              autoComplete="cc-csc"
              value={value.card.cvc}
              onChange={(e) => setCard("cvc", e.target.value.replace(/\D/g, "").slice(0, 4))}
              placeholder="3 digits on the back"
            />
          </label>
        </div>
        <label className="field" htmlFor={idPrefix + "-holder"}>
          Name on card
          <input id={idPrefix + "-holder"} className="input" autoComplete="cc-name" value={value.card.holder} onChange={(e) => setCard("holder", e.target.value)} placeholder="As written on the card" />
        </label>
      </div>

      <div className="plan-summary">
        <div className="plan-summary__main">
          <p className="plan-summary__price">
            {shown.amount !== shown.originalAmount && <s className="muted">{formatTnd(shown.originalAmount)}</s>} <span className="num">{formatTnd(shown.amount)}</span>/{per}
          </p>
          <p className="plan-summary__name">{shown.name}</p>
          {shown.offer && (
            <p className="plan-summary__offer">
              <Icon name="check" size={12} /> {shown.offer.name}: −{shown.offer.percentOff}%{shown.offer.code ? " with " + shown.offer.code : ""}
              {value.promo && (
                <button type="button" className="link-button small" onClick={() => onChange({ ...value, promo: null })}>
                  Remove
                </button>
              )}
            </p>
          )}
        </div>
        {plans.length > 1 && (
          <button type="button" className="link-button plan-summary__change" onClick={() => setChanging(!changing)} aria-expanded={changing}>
            Change
          </button>
        )}
      </div>
      {changing && (
        <div className="interval-pick" role="group" aria-label="Choose a plan">
          {plans.map((p) => (
            <button key={p._id} type="button" className="interval-pick__option" aria-pressed={value.planId === p._id} onClick={() => choosePlan(p._id)}>
              <span className="interval-pick__label">
                {p.name}
                {p.badge && <span className="plan-save">{p.badge}</span>}
              </span>
              <span className="interval-pick__price num">
                {formatTnd(p.amount)} / {PER[p.interval] || p.days + " days"}
              </span>
            </button>
          ))}
        </div>
      )}

      {promoOpen ? (
        <div className="promo">
          <label className="field" htmlFor={idPrefix + "-promo"}>
            Promo code
            <span className="promo__row">
              <input
                id={idPrefix + "-promo"}
                className="input"
                value={promoInput}
                onChange={(e) => {
                  setPromoInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20));
                  setPromoError("");
                }}
                placeholder="WELCOME20"
              />
              <button type="button" className="btn btn--small" disabled={checking || promoInput.length < 3} onClick={() => applyPromo(promoInput)}>
                {checking ? "Checking…" : "Apply"}
              </button>
            </span>
          </label>
          {promoError && (
            <p className="form-error" role="alert">
              <Icon name="warning" />
              {promoError}
            </p>
          )}
        </div>
      ) : (
        !value.promo && (
          <button type="button" className="link-button promo__open" onClick={() => setPromoOpen(true)}>
            Have a promo code?
          </button>
        )
      )}

      <p className="checkout__terms">
        By clicking the button below, you agree that TuniBudget will charge <strong>{formatTnd(shown.amount)}</strong> for {shown.days} days of Premium. You can cancel the
        renewal at any time from <em>My plan</em>; Premium then stays until the end of the period.
      </p>
      <p className="checkout__secure">
        <Icon name="lock" size={12} /> Secure, encrypted payment. Your full card number is never stored.
      </p>
    </div>
  );
}

/**
 * result: { ok: true, payment } or { ok: false, message, card }.
 * The buttons are given by the page: onPrimary / onSecondary.
 */
export function PaymentResult({ result, primaryLabel, onPrimary, secondaryLabel, onSecondary }) {
  const p = result.payment;
  return (
    <section className={"panel payment-result" + (result.ok ? " payment-result--ok" : " payment-result--failed")} role="status" aria-live="polite">
      <span className="payment-result__icon" aria-hidden="true">
        <Icon name={result.ok ? "check" : "cross"} size={34} />
      </span>
      <h1 className="payment-result__title">{result.ok ? "Payment successful" : "Payment failed"}</h1>
      <p className="payment-result__text">{result.ok ? "Welcome to TuniBudget Premium! Every Premium feature is unlocked." : result.message}</p>

      {result.ok ? (
        <dl className="payment-result__receipt">
          <div>
            <dt>Plan</dt>
            <dd>{p.planName || INTERVAL_LABEL[p.interval] || "Premium"}</dd>
          </div>
          {p.offer && (
            <div>
              <dt>Offer</dt>
              <dd>
                {p.offer.name} (−{p.offer.percentOff}%)
              </dd>
            </div>
          )}
          <div>
            <dt>Amount paid</dt>
            <dd className="num">{formatTnd(p.amount)}</dd>
          </div>
          {p.card && (
            <div>
              <dt>Card</dt>
              <dd>
                {p.card.brand} •••• <span className="num">{p.card.last4}</span>
              </dd>
            </div>
          )}
          {p.periodEnd && (
            <div>
              <dt>Premium until</dt>
              <dd>{formatDayYear(p.periodEnd)}</dd>
            </div>
          )}
          <div>
            <dt>Receipt</dt>
            <dd className="num small">{p._id}</dd>
          </div>
        </dl>
      ) : (
        result.card && (
          <p className="muted small">
            {result.card.brand} •••• <span className="num">{result.card.last4}</span> · no money was taken
          </p>
        )
      )}

      <div className="payment-result__actions">
        <button type="button" className="btn btn--primary" onClick={onPrimary}>
          {primaryLabel}
        </button>
        {secondaryLabel && (
          <button type="button" className="btn" onClick={onSecondary}>
            {secondaryLabel}
          </button>
        )}
      </div>
    </section>
  );
}
