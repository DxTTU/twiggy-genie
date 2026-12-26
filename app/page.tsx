"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/* Twiggy Genie — single-page chat ordering UI.
   Auth: a demo/eval session is minted via POST /api/eval/token and kept in
   localStorage. The profile form re-mints a token with new restrictions,
   which the backend enforces server-side on every search/cart/order. */

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"];
const DIETS = [
  { value: "veg", label: "Vegetarian" },
  { value: "jain", label: "Jain" },
  { value: "eggetarian", label: "Eggetarian" },
  { value: "nonveg", label: "Non-vegetarian" },
];
const ALLERGEN_OPTIONS = ["peanut", "dairy", "gluten", "soy", "egg", "shellfish", "tree_nut"];
const QUICK_PROMPTS = [
  "Something spicy under ₹300, no peanuts",
  "Chicken biryani for two",
  "A dessert under ₹150",
  "Light jain lunch",
  "Something nice",
  "Show my cart",
];

interface TraceStep {
  step: string;
  detail?: string;
}
interface CartItem {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}
interface Cart {
  items: CartItem[];
  restaurant_id: string | null;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  valid: boolean;
  validation_errors: string[];
}
interface OrderInfo {
  order_id: string;
  status: string;
  total: number;
  eta_minutes?: number;
}
interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  is_open: boolean;
  eta_minutes: number;
  dishes: { id: string; name: string; price: number }[];
}
interface Message {
  id: number;
  role: "user" | "agent";
  text: string;
  trace?: TraceStep[];
  refused?: boolean;
  clarifying?: boolean;
}
interface ProfileForm {
  diet: string;
  allergens: string[];
  city: string;
  budget: string;
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
const DEFAULT_PROFILE: ProfileForm = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: "500" };

export default function Home() {
  const [token, setToken] = useState<string | null>(null);
  const [profile, setProfile] = useState<ProfileForm>(DEFAULT_PROFILE);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [cart, setCart] = useState<Cart | null>(null);
  const [order, setOrder] = useState<OrderInfo | null>(null);
  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [needsConfirmation, setNeedsConfirmation] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const conversationId = useRef<string>("");
  const messageId = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const pushMessage = useCallback((m: Omit<Message, "id">) => {
    messageId.current += 1;
    const id = messageId.current;
    setMessages((prev) => [...prev, { ...m, id }]);
  }, []);

  const authFetch = useCallback(
    async (path: string, init: RequestInit = {}, tok?: string) => {
      const res = await fetch(path, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tok ?? token}`,
          ...(init.headers ?? {}),
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
      }
      return data;
    },
    [token]
  );

  const loadRestaurants = useCallback(
    async (tok: string, city: string) => {
      try {
        const data = await authFetch(`/api/restaurants?city=${encodeURIComponent(city)}`, {}, tok);
        setRestaurants(Array.isArray(data?.restaurants) ? data.restaurants.slice(0, 6) : []);
      } catch {
        setRestaurants([]);
      }
    },
    [authFetch]
  );

  const startSession = useCallback(
    async (p: ProfileForm, greet: boolean) => {
      setSessionLoading(true);
      setError(null);
      try {
        const budget = p.budget.trim() ? Number(p.budget) : null;
        const res = await fetch("/api/eval/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            diet: p.diet,
            allergens: p.allergens,
            city: p.city,
            budget: budget && Number.isFinite(budget) && budget > 0 ? budget : null,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.token) throw new Error(data?.error?.message ?? "Could not start a session");
        localStorage.setItem("twiggy-token", data.token);
        localStorage.setItem("twiggy-profile", JSON.stringify(p));
        conversationId.current =
          typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `conv-${Date.now()}`;
        setToken(data.token);
        setCart(null);
        setOrder(null);
        setNeedsConfirmation(false);
        setMessages([]);
        if (greet) {
          pushMessage({
            role: "agent",
            text: `Hi, I'm Genie. I'll order around your restrictions (${p.diet}${p.allergens.length ? `, no ${p.allergens.join(", ")}` : ""}, ${p.city}${budget ? `, budget ${inr(budget)}` : ""}) and always show a preview before placing anything. What are you in the mood for?`,
          });
        }
        void loadRestaurants(data.token, p.city);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not start a session. Is the backend running?");
      } finally {
        setSessionLoading(false);
      }
    },
    [loadRestaurants, pushMessage]
  );

  // Restore or create the demo session on first load.
  useEffect(() => {
    let savedProfile = DEFAULT_PROFILE;
    try {
      const raw = localStorage.getItem("twiggy-profile");
      if (raw) savedProfile = { ...DEFAULT_PROFILE, ...JSON.parse(raw) };
    } catch {
      /* ignore */
    }
    setProfile(savedProfile);
    void startSession(savedProfile, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, loading]);

  // Poll order tracking until delivered/cancelled.
  useEffect(() => {
    if (!order || !token) return;
    if (["DELIVERED", "CANCELLED"].includes(order.status)) return;
    const timer = setInterval(async () => {
      try {
        const data = await authFetch(`/api/orders/${order.order_id}`);
        setOrder((prev) =>
          prev ? { ...prev, status: data.status ?? prev.status, eta_minutes: data.eta_minutes ?? prev.eta_minutes } : prev
        );
      } catch {
        /* keep last known status */
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [order, token, authFetch]);

  const send = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || loading) return;
      if (!token) {
        setError("Session isn't ready yet — give it a second and try again.");
        return;
      }
      setError(null);
      setInput("");
      pushMessage({ role: "user", text });
      setLoading(true);
      try {
        const data = await authFetch("/api/genie/chat", {
          method: "POST",
          body: JSON.stringify({ text, conversationId: conversationId.current }),
        });
        if (data.conversationId) conversationId.current = data.conversationId;
        pushMessage({
          role: "agent",
          text: data.reply ?? "Done.",
          trace: Array.isArray(data.trace) ? data.trace : undefined,
          refused: Boolean(data.refused),
          clarifying: Boolean(data.clarifyingQuestion),
        });
        if (data.cart) setCart(data.cart);
        if (data.order) setOrder(data.order);
        setNeedsConfirmation(Boolean(data.needsConfirmation));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Something went wrong sending that message.");
        pushMessage({ role: "agent", text: "Sorry, that didn't go through. Please try again." });
      } finally {
        setLoading(false);
      }
    },
    [authFetch, loading, pushMessage, token]
  );

  const toggleAllergen = (a: string) =>
    setProfile((p) => ({
      ...p,
      allergens: p.allergens.includes(a) ? p.allergens.filter((x) => x !== a) : [...p.allergens, a],
    }));

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-6xl flex-col px-4 pb-8 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3 py-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            Twiggy <span className="text-orange-600">Genie</span>
          </h1>
          <p className="text-sm text-stone-500">
            Chat to order. Your diet, allergens and budget are enforced — and nothing is placed without your confirmation.
          </p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            token ? "bg-emerald-100 text-emerald-800" : "bg-stone-200 text-stone-600"
          }`}
          aria-live="polite"
        >
          {sessionLoading ? "Starting session…" : token ? `Session active · ${profile.city}` : "No session"}
        </span>
      </header>

      {error && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      <main className="grid flex-1 gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* ------------------------------------------------ chat column */}
        <section aria-label="Chat with Genie" className="flex min-h-[560px] flex-col rounded-2xl border border-stone-200 bg-white shadow-sm">
          <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-5" aria-live="polite">
            {messages.length === 0 && !sessionLoading && (
              <p className="text-sm text-stone-500">Say what you feel like eating to get started.</p>
            )}
            {messages.map((m) => (
              <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                    m.role === "user"
                      ? "rounded-br-md bg-orange-600 text-white"
                      : m.refused
                        ? "rounded-bl-md border border-amber-200 bg-amber-50 text-stone-800"
                        : "rounded-bl-md bg-stone-100 text-stone-800"
                  }`}
                >
                  <p className="whitespace-pre-line">{m.text}</p>
                  {m.trace && m.trace.length > 0 && (
                    <ul aria-label="What Genie did" className="mt-2 flex flex-wrap gap-1.5">
                      {m.trace.map((t, i) => (
                        <li
                          key={i}
                          title={t.detail ?? t.step}
                          className="rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-stone-600 ring-1 ring-stone-200"
                        >
                          {t.step}
                          {t.detail ? <span className="font-normal text-stone-400"> · {t.detail}</span> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ))}
            {loading && <p className="text-sm text-stone-400">Genie is thinking…</p>}
          </div>

          <div className="border-t border-stone-100 p-4">
            <div className="mb-3 flex flex-wrap gap-2" aria-label="Quick prompts">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => void send(q)}
                  disabled={loading || sessionLoading}
                  className="rounded-full border border-stone-200 px-3 py-1.5 text-xs font-medium text-stone-700 transition hover:border-orange-300 hover:text-orange-700 disabled:opacity-50"
                >
                  {q}
                </button>
              ))}
            </div>

            {needsConfirmation && (
              <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl bg-orange-50 px-3 py-2.5 ring-1 ring-orange-100">
                <span className="text-sm font-medium text-orange-900">Preview ready — place this order?</span>
                <button
                  type="button"
                  onClick={() => void send("yes, place the order")}
                  disabled={loading}
                  className="rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-orange-700 disabled:opacity-50"
                >
                  Yes, place the order
                </button>
                <button
                  type="button"
                  onClick={() => void send("no")}
                  disabled={loading}
                  className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm font-medium text-stone-700 transition hover:bg-stone-50 disabled:opacity-50"
                >
                  Not yet
                </button>
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void send(input);
              }}
              className="flex gap-2"
            >
              <label htmlFor="genie-input" className="sr-only">
                Message Genie
              </label>
              <input
                id="genie-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder='Try "spicy paneer under ₹350" or "make it two"'
                autoComplete="off"
                className="min-w-0 flex-1 rounded-xl border border-stone-300 px-4 py-2.5 text-sm outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
              />
              <button
                type="submit"
                disabled={loading || sessionLoading || !input.trim()}
                className="rounded-xl bg-stone-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-stone-700 disabled:opacity-50"
              >
                Send
              </button>
            </form>
          </div>
        </section>

        {/* ------------------------------------------------ side column */}
        <aside className="space-y-5">
          <section aria-label="Your profile and restrictions" className="rounded-2xl border border-stone-200 bg-white p-4 shadow-sm">
            <h2 className="mb-1 text-sm font-semibold">Your restrictions</h2>
            <p className="mb-3 text-xs text-stone-500">Enforced server-side on every dish Genie picks.</p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="diet" className="mb-1 block text-xs font-medium text-stone-600">Diet</label>
                <select
                  id="diet"
                  value={profile.diet}
                  onChange={(e) => setProfile((p) => ({ ...p, diet: e.target.value }))}
                  className="w-full rounded-lg border border-stone-300 px-2 py-2 text-sm"
                >
                  {DIETS.map((d) => (
                    <option key={d.value} value={d.value}>{d.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="city" className="mb-1 block text-xs font-medium text-stone-600">City</label>
                <select
                  id="city"
                  value={profile.city}
                  onChange={(e) => setProfile((p) => ({ ...p, city: e.target.value }))}
                  className="w-full rounded-lg border border-stone-300 px-2 py-2 text-sm"
                >
                  {CITIES.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>
            <fieldset className="mt-3">
              <legend className="mb-1.5 text-xs font-medium text-stone-600">Allergens to avoid</legend>
              <div className="flex flex-wrap gap-1.5">
                {ALLERGEN_OPTIONS.map((a) => {
                  const active = profile.allergens.includes(a);
                  return (
                    <button
                      key={a}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleAllergen(a)}
                      className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 transition ${
                        active
                          ? "bg-red-50 text-red-700 ring-red-200"
                          : "bg-white text-stone-600 ring-stone-200 hover:ring-stone-300"
                      }`}
                    >
                      {a.replace("_", " ")}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <div className="mt-3">
              <label htmlFor="budget" className="mb-1 block text-xs font-medium text-stone-600">
                Budget cap (₹, optional)
              </label>
              <input
                id="budget"
                inputMode="numeric"
                value={profile.budget}
                onChange={(e) => setProfile((p) => ({ ...p, budget: e.target.value.replace(/[^\d]/g, "") }))}
                placeholder="e.g. 500"
                className="w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
              />
            </div>
            <button
              type="button"
              onClick={() => void startSession(profile, true)}
              disabled={sessionLoading}
              className="mt-3 w-full rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-orange-700 disabled:opacity-50"
            >
              {sessionLoading ? "Applying…" : "Apply profile & restart chat"}
            </button>
          </section>

          <section aria-label="Your cart" className="rounded-2xl border border-stone-200 bg-white p-4 shadow-sm">
            <h2 className="mb-3 text-sm font-semibold">Cart</h2>
            {!cart || cart.items.length === 0 ? (
              <p className="text-sm text-stone-500">Empty for now — ask Genie for something tasty.</p>
            ) : (
              <>
                <ul className="space-y-2 text-sm">
                  {cart.items.map((i) => (
                    <li key={i.dish_id} className="flex items-baseline justify-between gap-2">
                      <span>
                        <span className="font-medium">{i.quantity} × {i.name}</span>
                        <span className="block text-xs text-stone-500">{inr(i.unit_price)} each</span>
                      </span>
                      <span className="font-medium">{inr(i.line_total)}</span>
                    </li>
                  ))}
                </ul>
                <dl className="mt-3 space-y-1 border-t border-stone-100 pt-3 text-sm">
                  <div className="flex justify-between text-stone-600"><dt>Subtotal</dt><dd>{inr(cart.subtotal)}</dd></div>
                  <div className="flex justify-between text-stone-600">
                    <dt>Delivery</dt><dd>{cart.delivery_fee === 0 ? "Free" : inr(cart.delivery_fee)}</dd>
                  </div>
                  <div className="flex justify-between font-semibold"><dt>Total</dt><dd>{inr(cart.total)}</dd></div>
                  <div className="flex justify-between text-stone-600"><dt>ETA</dt><dd>~{cart.eta_minutes} min</dd></div>
                </dl>
                {cart.valid ? (
                  <p className="mt-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800">
                    Passes your diet, allergen and budget checks.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-1 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">
                    {cart.validation_errors.map((e, i) => (
                      <li key={i}>{e}</li>
                    ))}
                  </ul>
                )}
                {needsConfirmation && (
                  <button
                    type="button"
                    onClick={() => void send("yes, place the order")}
                    disabled={loading}
                    className="mt-3 w-full rounded-lg bg-orange-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-orange-700 disabled:opacity-50"
                  >
                    Confirm & place order · {inr(cart.total)}
                  </button>
                )}
              </>
            )}
          </section>

          {order && (
            <section aria-label="Order tracking" className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 shadow-sm">
              <h2 className="mb-1 text-sm font-semibold text-emerald-900">Order tracking</h2>
              <p className="text-sm text-emerald-900">
                <span className="font-semibold">{order.status.replaceAll("_", " ")}</span>
                {order.eta_minutes ? ` · ETA ~${order.eta_minutes} min` : ""}
              </p>
              <p className="mt-1 break-all text-xs text-emerald-700">
                {order.order_id} · {inr(order.total)}
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => void send("track my order")}
                  disabled={loading}
                  className="rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-medium text-emerald-800 disabled:opacity-50"
                >
                  Track
                </button>
                {!["DELIVERED", "CANCELLED"].includes(order.status) && (
                  <button
                    type="button"
                    onClick={() => void send("cancel my order")}
                    disabled={loading}
                    className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 disabled:opacity-50"
                  >
                    Cancel order
                  </button>
                )}
              </div>
            </section>
          )}

          <section aria-label="Restaurants near you" className="rounded-2xl border border-stone-200 bg-white p-4 shadow-sm">
            <h2 className="mb-1 text-sm font-semibold">Open in {profile.city}</h2>
            <p className="mb-3 text-xs text-stone-500">Only places with dishes that fit your restrictions.</p>
            {restaurants.length === 0 ? (
              <p className="text-sm text-stone-500">No restaurants loaded yet.</p>
            ) : (
              <ul className="space-y-2.5">
                {restaurants.map((r) => (
                  <li key={r.id} className="flex items-start justify-between gap-2 text-sm">
                    <span>
                      <span className="font-medium">{r.name}</span>
                      <span className="block text-xs text-stone-500">
                        {r.cuisine} · ★{r.rating} · ~{r.eta_minutes} min
                        {r.dishes[0] ? ` · ${r.dishes[0].name} ${inr(r.dishes[0].price)}` : ""}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void send(`order from ${r.name}, whatever they recommend`)}
                      disabled={loading || sessionLoading}
                      className="shrink-0 rounded-lg border border-orange-200 px-2.5 py-1 text-xs font-medium text-orange-700 transition hover:bg-orange-50 disabled:opacity-50"
                    >
                      Order
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </main>

      <footer className="pt-5 text-center text-xs text-stone-400">
        Genie previews every order and waits for your explicit confirmation. Orders above {inr(2000)} need a double confirmation.
      </footer>
    </div>
  );
}
