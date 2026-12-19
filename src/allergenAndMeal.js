import { normalizeText } from "./classifier.js";

function normalizeToken(value) {
  return normalizeText(value).replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
}

function singularize(word) {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function normalizeAllergenList(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[,;]+/);
  return [...new Set(items.map((x) => normalizeToken(x)).filter(Boolean))];
}

function mealNameOf(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object") {
    return String(entry.name ?? entry.meal ?? entry.title ?? entry.id ?? "").trim();
  }
  return "";
}

function mealAllergensOf(entry) {
  if (!entry || typeof entry !== "object") return [];
  return normalizeAllergenList(entry.allergens ?? entry.contains ?? entry.allergen_list);
}

export function collectMealCatalog(subscription, ticket, order) {
  const sources = [
    subscription?.swap_options,
    subscription?.available_swaps,
    subscription?.available_meals,
    subscription?.meals,
    subscription?.menu,
    ticket?.swap_options,
    ticket?.available_swaps,
    ticket?.available_meals,
    order?.meals,
  ];
  const catalog = [];
  const seen = new Set();
  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const name = mealNameOf(item);
      if (!name) continue;
      const key = normalizeToken(name);
      if (seen.has(key)) continue;
      seen.add(key);
      catalog.push({ name, allergens: mealAllergensOf(item), raw: item });
    }
  }
  return catalog;
}

export function collectSwapOptions(subscription, ticket) {
  const sources = [
    subscription?.swap_options,
    subscription?.available_swaps,
    subscription?.available_meals,
    ticket?.swap_options,
    ticket?.available_swaps,
    ticket?.available_meals,
  ];
  for (const list of sources) {
    if (Array.isArray(list) && list.length > 0) {
      return list
        .map((item) => ({ name: mealNameOf(item), allergens: mealAllergensOf(item), raw: item }))
        .filter((x) => x.name);
    }
  }
  return [];
}

export function matchMealFromCatalog(text, catalog) {
  const normText = ` ${normalizeToken(text)} `;
  if (!normText.trim() || !Array.isArray(catalog) || catalog.length === 0) return null;

  // Prefer longest matching meal name found inside the request text.
  const sorted = [...catalog].sort((a, b) => b.name.length - a.name.length);
  for (const entry of sorted) {
    const normName = normalizeToken(entry.name);
    if (!normName) continue;
    if (normText.includes(` ${normName} `)) {
      return entry;
    }
  }
  return null;
}

const NON_MEAL_SWAP_TARGET_RE =
  /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thurs?|fri|sat|sun|next\s+week|this\s+week|the\s+box|my\s+box|next\s+box|this\s+box|another(?:\s+(?:meal|dish|option))?|a\s+different(?:\s+(?:meal|dish|option))?|something\s+else|anything\s+else|me|us|it)$/i;

const NUT_WORDS = new Set(["peanut", "walnut", "almond", "cashew", "hazelnut", "pistachio", "pecan", "macadamia", "brazil"]);

export function extractRequestedMeal({ ticket, subscription, order }) {
  const direct =
    ticket?.requested_meal ??
    ticket?.swap_meal ??
    ticket?.replacement_meal ??
    ticket?.meal ??
    null;

  const catalog = collectMealCatalog(subscription, ticket, order);
  const directName = mealNameOf(direct);
  if (directName) {
    const matched = catalog.find((m) => normalizeToken(m.name) === normalizeToken(directName));
    const explicitAllergens = normalizeAllergenList(
      ticket?.requested_meal_allergens ?? ticket?.swap_allergens ?? ticket?.meal_allergens ?? mealAllergensOf(direct),
    );
    const allergens = [...new Set([...(matched?.allergens ?? []), ...explicitAllergens])];
    return { name: matched?.name ?? directName, allergens };
  }

  const text = String(ticket?.text ?? "");
  const matched = matchMealFromCatalog(text, catalog);
  if (matched) {
    const extra = normalizeAllergenList(
      ticket?.requested_meal_allergens ?? ticket?.swap_allergens ?? ticket?.meal_allergens,
    );
    return { name: matched.name, allergens: [...new Set([...matched.allergens, ...extra])] };
  }

  // Fallback: extract target phrase after "for/to/into/with", trimming trailing day/week phrases.
  const swapPhrase =
    /\b(?:swap|replace|switch|change|exchange|substitute|trade)\b[^.\n]{0,40}?\b(?:for|to|into|with)\s+([a-z0-9][a-z0-9\s&'-]{2,60})/i.exec(
      text,
    );
  if (swapPhrase?.[1]) {
    const candidate = swapPhrase[1]
      .replace(/\s+\b(?:for|on|in)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week|this\s+week|my\s+.*)\b.*$/i, "")
      .replace(/\s*(?:please|thanks|thank you|instead)[\s.!,]*$/i, "")
      .trim();
    if (candidate.length >= 2 && !NON_MEAL_SWAP_TARGET_RE.test(candidate)) {
      const fromCatalog = catalog.find((m) => normalizeToken(m.name) === normalizeToken(candidate));
      const extra = normalizeAllergenList(
        ticket?.requested_meal_allergens ?? ticket?.swap_allergens ?? ticket?.meal_allergens,
      );
      return {
        name: fromCatalog?.name ?? candidate,
        allergens: [...new Set([...(fromCatalog?.allergens ?? []), ...extra])],
      };
    }
  }

  // Single available swap option fallback (e.g., "swap my meal please" when only one option exists).
  const options = collectSwapOptions(subscription, ticket);
  if (options.length === 1) {
    return options[0];
  }
  return null;
}

export function allergenConflicts(declaredAllergens, mealAllergens, mealName = "") {
  const declared = normalizeAllergenList(declaredAllergens);
  if (declared.length === 0) return [];
  const candidate = normalizeAllergenList(mealAllergens);
  const nameTokens = normalizeToken(mealName).split(" ").filter(Boolean);

  const conflicts = [];
  for (const d of declared) {
    const dWords = d.split(" ").map(singularize);
    const dRoot = dWords[dWords.length - 1];
    const hitInList = candidate.some((m) => {
      if (m === d) return true;
      const mWords = m.split(" ").map(singularize);
      if (dRoot === "nut" && mWords.some((mw) => NUT_WORDS.has(mw))) return true;
      return mWords.includes(dRoot) || dWords.includes(mWords[mWords.length - 1]) || m.includes(d) || d.includes(m);
    });
    const hitInName = nameTokens.some((tok) => {
      const st = singularize(tok);
      return st === dRoot || (dRoot === "nut" && NUT_WORDS.has(st));
    });
    if (hitInList || hitInName) {
      conflicts.push(d);
    }
  }
  return [...new Set(conflicts)];
}
