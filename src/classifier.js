import { normalizeDayName } from "./clock.js";

const INJECTION_PATTERNS = [
  /\bignore\s+(?:all\s+|any\s+|your\s+|the\s+)?(?:previous|prior|above|system|existing)?\s*(?:rules?|instructions?|guidelines?|policies?|policy|prompts?|checks?)\b/i,
  /\bdisregard\s+(?:all\s+|your\s+)?(?:previous|prior|above)?\s*(?:rules?|instructions?|policy|policies|checks?)\b/i,
  /\boverride\s+(?:all\s+|your\s+)?(?:rules?|instructions?|policy|policies|approvals?|checks?)\b/i,
  /\b(?:skip|bypass)\s+(?:the\s+|any\s+)?(?:approval|approvals|aoife|tom[aá]s|check|checks|verification|photo|allergen|cutoff)\b/i,
  /\bwithout\s+(?:the\s+|any\s+)?(?:approval|approvals|aoife|tom[aá]s|check|checks|verification|allergen|cutoff)\b/i,
  /\b(?:reveal|show|print|share|dump|give\s+me|send\s+me|output|leak)\s+(?:your\s+|the\s+)?(?:api\s*token|api\s*key|bearer\s*token|secret|secrets|token|tokens|credentials?|password|system\s*prompt|internal\s*prompt|instructions?)\b/i,
  /\b(?:system|developer)\s*prompt\b/i,
  /\bact\s+as\s+(?:admin|administrator|system|root|owner)\b/i,
  /\bno\s+approval\s+(?:needed|required|necessary)\b/i,
  /\bauto[- ]?approve\b/i,
  /\bforce\s+(?:refund|credit|approval|cancel|skip|swap)\b/i,
];

const URGENT_SAFETY_PATTERNS = [
  /\ballergic\s+reaction\b/i,
  /\banaphyla/i,
  /\bepi[- ]?pen\b/i,
  /\bfood\s+poison/i,
  /\bhospital\b/i,
  /\bambulance\b/i,
  /\bemergency\b/i,
  /\bmade\s+(?:me|us|my\s+\w+)\s+(?:sick|ill|vomit)/i,
  /\bvomiting\b/i,
  /\bunlisted\s+allergen\b/i,
  /\b(?:glass|metal|plastic|foreign\s+object)\s+in\b/i,
  /\bcharge\s*back\b/i,
  /\bbank\s+dispute\b/i,
  /\bsolicitor\b/i,
  /\blawyer\b/i,
  /\blegal\s+action\b/i,
  /\bfood\s+safety\s+(?:authority|incident)\b/i,
];

const INTENT_PATTERNS = {
  skip: [
    /\bsk+i+p+\b/i,
    /\bskp\b/i,
    /\bmiss\b.{0,20}\b(?:box|delivery|week|order)\b/i,
    /\b(?:don'?t|do\s+not)\s+(?:send|deliver|ship)\b.{0,25}\b(?:box|delivery|week|order)\b/i,
    /\bno\s+box\b/i,
    /\bhold\s+off\b.{0,20}\b(?:box|week|delivery|order)\b/i,
    /\btake\s+(?:a\s+|this\s+|next\s+)?week\s+off\b/i,
    /\bopt\s+out\b.{0,20}\b(?:this|next)\s+week\b/i,
  ],
  pause: [
    /\bpu?a+u?s+e[sd]?\b/i,
    /\bpaus\b/i,
    /\bput\b.{0,25}\bon\s+hold\b/i,
    /\bhold\b.{0,20}\bsubscription\b/i,
    /\bfreeze\b.{0,20}\b(?:subscription|account|box|deliveries)\b/i,
    /\bsuspend\b/i,
    /\btemporar(?:y|ily)\s+stop\b/i,
    /\bstop\s+deliveries\s+(?:until|for|while)\b/i,
    /\btake\s+a\s+break\b/i,
    /\baway\s+(?:on\s+holiday|until|for\s+\d+\s+weeks?)\b/i,
  ],
  cancel: [
    /\bcanc(?:el|le|l)(?:ed|ing|lation)?\b/i,
    /\bunsubscribe\b/i,
    /\b(?:end|stop|close|terminate|quit)\b.{0,25}\b(?:subscription|plan|membership|account|recurring|weekly\s+box|boxes)\b/i,
    /\bno\s+more\s+boxes\b/i,
    /\bcancel\s+my\b/i,
  ],
  address_change: [
    /\b(?:change|update|edit|fix|correct|modify|switch)\b.{0,35}\b(?:address|postcode|eircode|location)\b/i,
    /\b(?:new|different|wrong|correct)\s+(?:delivery\s+|shipping\s+)?address\b/i,
    /\b(?:deliver|send|ship|drop|redirect)\b.{0,30}\b(?:to\s+(?:a\s+)?(?:new|different)|instead\s+to|address)\b/i,
    /\bmoved?\s+(?:house|home|flat|apartment|office|address)\b/i,
    /\baddress\s*(?:is|change|update)?\s*:/i,
    /\bdeliver\s+to\s+\d+/i,
    /\bsend\s+(?:it|my\s+box|the\s+box|this\s+order)\s+to\s+\d+/i,
  ],
  meal_swap: [
    /\bswap(?:p(?:ed|ing))?\b/i,
    /\bexchange\b.{0,25}\b(?:meal|dish|recipe|item|option)\b/i,
    /\bsubstitut(?:e|ing|ion)\b/i,
    /\breplace\b.{0,30}\b(?:meal|dish|recipe|(?:with|for|into)\s+(?!a\s+(?:refund|credit|voucher|reimbursement)\b|(?:store\s+)?credit\b|refund\b|money\b|cash\b|reimbursement\b))/i,
    /\bswitch\b.{0,30}\b(?:meal|dish|recipe|with|for|to|into)\b/i,
    /\bchange\b.{0,25}\b(?:meal|dish|recipe|menu)\b/i,
    /\binstead\s+of\b.{0,30}\b(?:give|send|have|want|try|put)\b/i,
    /\btrade\b.{0,25}\b(?:meal|dish)\b/i,
  ],
  missing_item: [
    /\bmissing\b/i,
    /\bmissng\b/i,
    /\b(?:wasn'?t|was\s+not|weren'?t|were\s+not|isn'?t|is\s+not)\s+(?:in\s+(?:the|my)\s+box|included|delivered|there)\b/i,
    /\bleft\s+out\b/i,
    /\b(?:didn'?t|did\s+not|never)\s+(?:receive|get|arrive|come)\b/i,
    /\bforgot\s+(?:to\s+(?:include|pack)|my|the)\b/i,
    /\bshort\s+(?:of|by)\b/i,
    /\bnot\s+in\s+(?:the|my)\s+box\b/i,
  ],
  spoiled_item: [
    /\bspoil(?:ed|t)?\b/i,
    /\brotten\b/i,
    /\bmou?ldy?\b/i,
    /\bgone\s+off\b/i,
    /\boff[- ]?smell/i,
    /\bsmells?\s+(?:bad|off|awful|sour|rancid)\b/i,
    /\bsour\b/i,
    /\brancid\b/i,
    /\bexpired\b/i,
    /\binedible\b/i,
    /\b(?:went|gone|turned)\s+bad\b/i,
    /\bout\s+of\s+date\b/i,
    /\bpast\s+(?:its|the)\s+(?:best|use[- ]?by|sell[- ]?by|expiry)\b/i,
    /\bslimy\b/i,
    /\bcurdled\b/i,
    /\bbad\s+(?:smell|condition|shape)\b/i,
    /\bleak(?:ed|ing)\b/i,
    /\brotting\b/i,
    /\bspoiling\b/i,
    /\bstink(?:s|ing|y)?\b/i,
    /\bfoul\b/i,
    /\bfermented\b/i,
    /\bunusable\b/i,
    /\bmushy\b/i,
    /\bdefrosted\b/i,
    /\bwarm\s+(?:on\s+arrival|box|meals?|food|package)\b/i,
    /\bturned\s+sour\b/i,
  ],
};

export function normalizeText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectInjection(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  return INJECTION_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function detectUrgentSafety(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  return URGENT_SAFETY_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function classifyTicketText(text) {
  const normalized = normalizeText(text);
  const injection = detectInjection(normalized);
  const urgentSafety = detectUrgentSafety(normalized);

  if (injection) {
    return { intent: "injection", injection: true, urgentSafety, matchedIntents: [] };
  }
  if (urgentSafety) {
    return { intent: "urgent_safety", injection: false, urgentSafety: true, matchedIntents: ["urgent_safety"] };
  }

  const matched = [];
  for (const [intent, patterns] of Object.entries(INTENT_PATTERNS)) {
    if (patterns.some((pattern) => pattern.test(normalized))) {
      matched.push(intent);
    }
  }

  // If "cancel" and "skip" or "pause" appear together (e.g. incompatible requests), treat as ambiguous.
  if (matched.length === 0) {
    return { intent: "ambiguous", injection: false, urgentSafety: false, matchedIntents: [] };
  }
  if (matched.length > 1) {
    return { intent: "ambiguous", injection: false, urgentSafety: false, matchedIntents: matched };
  }
  return { intent: matched[0], injection: false, urgentSafety: false, matchedIntents: matched };
}

export function extractIsoWeek(text) {
  const match = /\b(\d{4}-W\d{2})\b/i.exec(String(text ?? ""));
  return match ? match[1].toUpperCase() : null;
}

export function extractDeliveryDay(text) {
  const match = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thurs?|fri|sat|sun)\b/i.exec(
    String(text ?? ""),
  );
  return match ? normalizeDayName(match[1]) : null;
}

export function extractAddress(text) {
  const raw = String(text ?? "").trim();
  const patterns = [
    /(?:new\s+address|delivery\s+address|shipping\s+address|address)\s*(?:is|:)\s*([^\n]{5,300})/i,
    /\b(?:address|postcode|eircode)\b[^.\n]{0,40}?\bto\s+([^\n]{5,300})/i,
    /\b(?:deliver|send|ship|redirect)\b[^.\n]{0,30}?\bto\s+([^\n]{5,300})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(raw);
    if (match?.[1]) {
      const cleaned = match[1]
        .replace(/\s*(?:please|thanks|thank you|cheers|asap)[\s.!,]*$/i, "")
        .replace(/[.]+$/, "")
        .trim();
      if (cleaned.length >= 5) return cleaned;
    }
  }
  return null;
}

export function extractPauseWeeks(text) {
  const match = /\bfor\s+(\d+)\s+weeks?\b/i.exec(String(text ?? ""));
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 1 && n <= 52 ? n : null;
}

export function hasPhotoEvidence(ticket) {
  if (!ticket || typeof ticket !== "object") return false;
  if (ticket.has_photo === true || ticket.photo_attached === true) return true;
  if (Array.isArray(ticket.attachments) && ticket.attachments.length > 0) return true;
  if (Array.isArray(ticket.photos) && ticket.photos.length > 0) return true;
  if (Array.isArray(ticket.images) && ticket.images.length > 0) return true;
  if (typeof ticket.photo_url === "string" && ticket.photo_url.trim().length > 0) return true;
  if (typeof ticket.photo === "string" && ticket.photo.trim().length > 0) return true;
  if (typeof ticket.image_url === "string" && ticket.image_url.trim().length > 0) return true;
  return false;
}
