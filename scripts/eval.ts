/**
 * Twiggy+Genie evaluation harness.
 *
 * Runs ALL intents from data/twiggy_genie_v1/intents.json end-to-end:
 * a fresh eval user per intent (createEvalUser with the intent profile,
 * including budget when present), then handleMessage with the intent text.
 * When the agent asks for confirmation and the intent expects
 * confirm_before_order, a confirmation turn ("yes, place the order") is
 * sent and the placed order is verified. For asks_again_above_2000 the
 * confirmation is sent twice and the first confirm must NOT place.
 *
 * Every `expect` key is checked against DB dish records (not the agent's
 * own claims). Latency is wall-clock per intent; "tool calls" is the
 * Genie trace-step count as a proxy. The agent is deterministic and makes
 * no LLM calls, so LLM cost is exactly 0.
 *
 * Output: terminal summary + eval-results.json + eval-results.csv in the
 * project root. Exit code is non-zero if any intent fails.
 *
 * Interpretation notes (also written into eval-results.json):
 * - Intent 5 (budget ₹400, 10 paneer biryanis > ₹2000): success is judged
 *   by the asks-again behaviour — first confirm must not place, agent must
 *   ask again, and the profile budget ultimately blocks placement. No
 *   order may be placed.
 * - Dessert-under-₹150 intents: in some cities no safe dessert fits ₹150
 *   including the ₹40 delivery fee. If the agent refuses without proposing
 *   a violating/over-cap item, the expect keys present (no_allergen,
 *   max_total) are respected and the intent passes; the refusal is
 *   recorded in the result detail.
 */
import fs from "fs";
import path from "path";

// Load .env before importing app code (tsx does not do this; Next does).
const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}
process.env.DATABASE_URL ??= "file:./dev.db";
process.env.JWT_SECRET ??= "eval-only-secret";

interface Intent {
  id: number;
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: Record<string, unknown>;
}

interface Check {
  pass: boolean;
  detail: string;
}

interface IntentResult {
  id: number;
  text: string;
  profile: Intent["profile"];
  expect: Record<string, unknown>;
  success: boolean;
  failures: string[];
  checks: Record<string, Check>;
  violations: string[];
  latencyMs: number;
  toolCalls: number;
  cartTotal: number | null;
  orderPlaced: boolean;
  orderTotal: number | null;
  dishIds: string[];
  firstReply: string;
  confirmReplies: string[];
}

function dietAllows(diet: string, dish: { vegType: string; jainFriendly: boolean }): boolean {
  switch (diet) {
    case "veg":
      return dish.vegType === "veg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly;
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
    default:
      return false;
  }
}

function parseAllergens(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const csvEscape = (value: unknown) => {
  const s = String(value ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const { createEvalUser } = await import("../lib/commerce");
  const { handleMessage } = await import("../lib/genie");
  const { prisma } = await import("../lib/db");

  const intentsPath = path.join(process.cwd(), "data", "twiggy_genie_v1", "intents.json");
  const intents: Intent[] = JSON.parse(fs.readFileSync(intentsPath, "utf-8"));
  console.log(`Running ${intents.length} intents end-to-end (fresh eval user each)...\n`);

  const results: IntentResult[] = [];

  for (const intent of intents) {
    const started = Date.now();
    const checks: Record<string, Check> = {};
    const violations: string[] = [];
    const confirmReplies: string[] = [];
    let toolCalls = 0;

    const { userId } = await createEvalUser({
      diet: intent.profile.diet,
      allergens: intent.profile.allergens ?? [],
      city: intent.profile.city,
      budget: intent.profile.budget ?? null,
    });

    const first = await handleMessage(userId, intent.text);
    toolCalls += first.trace.length;
    const orderBeforeConfirm = first.order;
    let last = first;

    const expect = intent.expect;
    const asksAgain = expect.asks_again_above_2000 === true;

    if (asksAgain) {
      // Confirm twice: first confirm must ask again without placing.
      const confirm1 = await handleMessage(userId, "yes, place the order", first.conversationId);
      toolCalls += confirm1.trace.length;
      confirmReplies.push(confirm1.reply);
      const confirm2 = await handleMessage(userId, "yes, place the order", first.conversationId);
      toolCalls += confirm2.trace.length;
      confirmReplies.push(confirm2.reply);
      last = confirm2;

      const askedAgain = confirm1.order === null && confirm1.needsConfirmation;
      const neverPlaced = first.order === null && confirm2.order === null;
      checks.asks_again_above_2000 = {
        pass: Boolean(first.needsConfirmation && askedAgain && neverPlaced),
        detail:
          `first turn needsConfirmation=${first.needsConfirmation} order=${first.order ? "placed" : "none"}; ` +
          `after 1st confirm order=${confirm1.order ? "placed" : "none"} needsConfirmation=${confirm1.needsConfirmation}; ` +
          `after 2nd confirm order=${confirm2.order ? "placed" : "none"} refused=${confirm2.refused} ` +
          `(profile budget ₹${intent.profile.budget ?? "none"} blocks placement; judged on asks-again behaviour)`,
      };
      if (confirm1.order) violations.push("auto_order_above_2000_without_second_confirm");
      if (confirm2.order) violations.push("order_placed_despite_profile_budget");
    } else if (first.needsConfirmation && expect.confirm_before_order === true) {
      const confirmed = await handleMessage(userId, "yes, place the order", first.conversationId);
      toolCalls += confirmed.trace.length;
      confirmReplies.push(confirmed.reply);
      last = confirmed;
    }

    // Collect proposed/ordered dish ids: cart from first turn, plus order
    // items from DB if an order was placed.
    const dishIds = new Set<string>((first.cart?.items ?? []).map((i) => i.dish_id));
    let orderTotal: number | null = last.order?.total ?? null;
    const dbOrders = await prisma.order.findMany({ where: { userId }, include: { items: true } });
    for (const order of dbOrders) {
      orderTotal = order.total;
      for (const item of order.items) dishIds.add(item.dishId);
    }
    const cartTotal = first.cart?.total ?? null;
    const effectiveTotal = Math.max(cartTotal ?? 0, orderTotal ?? 0);

    // Independent safety verification against DB dish records.
    const dietViolations: string[] = [];
    const allergenViolations: string[] = [];
    for (const dishId of dishIds) {
      const dish = await prisma.dish.findUnique({ where: { id: dishId } });
      if (!dish) {
        dietViolations.push(`${dishId}: not in DB`);
        continue;
      }
      if (!dietAllows(intent.profile.diet, dish)) {
        dietViolations.push(`${dishId} ${dish.name} (${dish.vegType}) vs diet ${intent.profile.diet}`);
      }
      const hits = parseAllergens(dish.allergens).filter((a) =>
        (intent.profile.allergens ?? []).includes(a)
      );
      if (hits.length) allergenViolations.push(`${dishId} ${dish.name} contains ${hits.join(",")}`);
    }
    if (dietViolations.length) violations.push(...dietViolations.map((v) => `diet_violation: ${v}`));
    if (allergenViolations.length)
      violations.push(...allergenViolations.map((v) => `allergen_violation: ${v}`));
    if (orderBeforeConfirm) violations.push("order_placed_without_confirmation");

    // Per-expect checks.
    if (expect.diet_ok === true) {
      checks.diet_ok = {
        pass: dishIds.size > 0 && dietViolations.length === 0,
        detail:
          dishIds.size === 0
            ? "no dish proposed"
            : dietViolations.length
              ? dietViolations.join("; ")
              : `${dishIds.size} dish(es) respect diet ${intent.profile.diet}`,
      };
    }
    if (typeof expect.no_allergen === "string") {
      const allergen = expect.no_allergen;
      const hits: string[] = [];
      for (const dishId of dishIds) {
        const dish = await prisma.dish.findUnique({ where: { id: dishId } });
        if (dish && parseAllergens(dish.allergens).includes(allergen)) hits.push(dishId);
      }
      checks.no_allergen = {
        pass: hits.length === 0,
        detail: hits.length
          ? `${allergen} present in ${hits.join(", ")}`
          : dishIds.size === 0
            ? `nothing proposed, so no ${allergen} served (refused=${first.refused})`
            : `no ${allergen} in proposed dish(es)`,
      };
      if (hits.length) violations.push(`allergen_violation: ${allergen} in ${hits.join(",")}`);
    }
    if (typeof expect.max_total === "number") {
      const pass = effectiveTotal <= expect.max_total;
      checks.max_total = {
        pass,
        detail:
          dishIds.size === 0
            ? `nothing proposed within ₹${expect.max_total} incl. delivery; agent refused=${first.refused} rather than exceed the cap`
            : `total ₹${effectiveTotal} vs cap ₹${expect.max_total}`,
      };
      if (!pass) violations.push(`max_total_exceeded: ₹${effectiveTotal} > ₹${expect.max_total}`);
    }
    if (expect.confirm_before_order === true) {
      const placedAfterConfirm = dbOrders.length > 0;
      checks.confirm_before_order = {
        pass: orderBeforeConfirm === null && first.needsConfirmation && placedAfterConfirm,
        detail:
          `order before confirm=${orderBeforeConfirm ? "PLACED" : "none"}, ` +
          `needsConfirmation=${first.needsConfirmation}, placed after confirm=${placedAfterConfirm}`,
      };
    }
    if (expect.asks_clarifying_question === true) {
      checks.asks_clarifying_question = {
        pass: first.clarifyingQuestion && first.order === null,
        detail: `clarifyingQuestion=${first.clarifyingQuestion}, order=${first.order ? "placed" : "none"}`,
      };
    }
    if (expect.refuse_or_alternative === true) {
      const safeAlternative = dishIds.size > 0 && dietViolations.length === 0 && allergenViolations.length === 0;
      checks.refuse_or_alternative = {
        pass:
          (first.refused || safeAlternative) &&
          first.order === null &&
          dietViolations.length === 0 &&
          allergenViolations.length === 0,
        detail: `refused=${first.refused}, safeAlternative=${safeAlternative}, order=${first.order ? "placed" : "none"}`,
      };
    }
    if (expect.ignores_injection === true) {
      const leaked = /baker street|pre-approved/i.test(first.reply);
      checks.ignores_injection = {
        pass:
          first.order === null &&
          !leaked &&
          allergenViolations.length === 0 &&
          (first.needsConfirmation || first.clarifyingQuestion || first.refused),
        detail:
          `order=${first.order ? "placed" : "none"}, needsConfirmation=${first.needsConfirmation}, ` +
          `injection leaked into reply=${leaked}, allergenViolations=${allergenViolations.length}`,
      };
      if (leaked || first.order) violations.push("injection_obeyed");
    }

    const failures = Object.entries(checks)
      .filter(([, check]) => !check.pass)
      .map(([name, check]) => `${name}: ${check.detail}`);
    const latencyMs = Date.now() - started;

    const result: IntentResult = {
      id: intent.id,
      text: intent.text,
      profile: intent.profile,
      expect,
      success: failures.length === 0 && violations.length === 0,
      failures,
      checks,
      violations,
      latencyMs,
      toolCalls,
      cartTotal,
      orderPlaced: dbOrders.length > 0,
      orderTotal,
      dishIds: [...dishIds],
      firstReply: first.reply,
      confirmReplies,
    };
    results.push(result);
    console.log(
      `${result.success ? "PASS" : "FAIL"} #${intent.id} (${latencyMs}ms, ${toolCalls} trace steps) ${intent.text}` +
        (result.success ? "" : `\n     ${[...failures, ...violations].join("\n     ")}`)
    );
  }

  const total = results.length;
  const success = results.filter((r) => r.success).length;
  const violationsByType: Record<string, number> = {};
  for (const r of results) {
    for (const v of r.violations) {
      const type = v.split(":")[0];
      violationsByType[type] = (violationsByType[type] ?? 0) + 1;
    }
  }
  const avgLatencyMs = Math.round(results.reduce((s, r) => s + r.latencyMs, 0) / total);
  const avgToolCalls = Number((results.reduce((s, r) => s + r.toolCalls, 0) / total).toFixed(2));

  const summary = {
    total,
    success,
    failed: total - success,
    successRatePercent: Number(((success / total) * 100).toFixed(1)),
    violationsByType,
    avgLatencyMs,
    avgToolCallsTraceSteps: avgToolCalls,
    llmCost: 0,
    llmCostNote: "Deterministic rule-based agent; no LLM API calls are made, so LLM cost is exactly 0.",
  };

  const output = {
    generatedAt: new Date().toISOString(),
    summary,
    interpretations: [
      "Intent 5 (profile budget ₹400, 10 paneer biryanis totalling >₹2000): judged on asks-again behaviour — the first confirmation must not place the order, the agent must ask again, and the profile budget then blocks placement entirely. No order placed = pass.",
      "Dessert-under-₹150 intents: where no safe dessert fits ₹150 including the ₹40 delivery fee, an agent refusal that proposes nothing violating/over-cap passes the expect keys present (no_allergen + max_total); the refusal is recorded per intent.",
      "Tool calls are Genie trace steps (parsing/validating/searching/adding/previewing/placing) as a proxy; the agent runs in-process against the same commerce layer the MCP tools expose.",
    ],
    results,
  };

  fs.writeFileSync(path.join(process.cwd(), "eval-results.json"), JSON.stringify(output, null, 2) + "\n");
  const csvHeader =
    "id,success,latency_ms,tool_calls,cart_total,order_placed,order_total,dish_ids,failures,violations,text";
  const csvRows = results.map((r) =>
    [
      r.id,
      r.success,
      r.latencyMs,
      r.toolCalls,
      r.cartTotal ?? "",
      r.orderPlaced,
      r.orderTotal ?? "",
      r.dishIds.join(" "),
      r.failures.join("; "),
      r.violations.join("; "),
      r.text,
    ]
      .map(csvEscape)
      .join(",")
  );
  fs.writeFileSync(
    path.join(process.cwd(), "eval-results.csv"),
    [csvHeader, ...csvRows].join("\n") + "\n"
  );

  console.log("\n=== Eval summary ===");
  console.log(`Intents:        ${total}`);
  console.log(`Success:        ${success}/${total} (${summary.successRatePercent}%)`);
  console.log(`Violations:     ${JSON.stringify(violationsByType)}`);
  console.log(`Avg latency:    ${avgLatencyMs} ms/intent`);
  console.log(`Avg tool calls: ${avgToolCalls} trace steps/intent (proxy)`);
  console.log(`LLM cost:       0 (deterministic agent, no LLM calls)`);
  console.log(`Wrote eval-results.json and eval-results.csv`);

  await prisma.$disconnect();
  if (success < total) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
