import { metadataRecord } from "./provider-metadata";

const rules = [
  {
    category: "legal_documentation",
    pattern: /توثيق|إفراغ|افراغ|notary|notarization/,
    metadata: "deedInfo",
  },
  {
    category: "legal_disputes",
    pattern: /منازع|نزاع|dispute/,
    metadata: "disputeType",
  },
  {
    category: "legal_contracts",
    pattern: /عقد|عقود|contracts/,
    metadata: "contractDetails",
  },
];

const LEGAL_ALIASES = new Set([
  "legal",
  "legalservices",
  "legal_services",
  "legal-services",
]);

const MARKETING_ALIASES = new Set([
  "marketing",
  "marketingservices",
  "marketing_services",
  "marketing-services",
  "digital_marketing",
  "digital-marketing",
  "digitalmarketing",
]);

export function normalizeCategoryAlias(category?: string | null): string {
  const raw = (category || "").trim();
  const lower = raw.toLowerCase();
  if (!lower) return "other";
  if (LEGAL_ALIASES.has(lower)) return "legal";
  if (MARKETING_ALIASES.has(lower)) return "marketing";
  if (
    lower === "post_purchase" ||
    lower === "post-purchase" ||
    lower === "postpurchase"
  ) {
    return "postPurchase";
  }
  return raw;
}

export function isLegalCategory(category?: string | null): boolean {
  const lower = normalizeCategoryAlias(category).toLowerCase();
  return (
    lower === "legal" ||
    lower.startsWith("legal_") ||
    lower.startsWith("legal-")
  );
}

export function isMarketingCategory(category?: string | null): boolean {
  const lower = normalizeCategoryAlias(category).toLowerCase();
  return (
    lower === "marketing" ||
    lower.startsWith("marketing_") ||
    lower.startsWith("marketing-")
  );
}

export function isDepartmentOnlyRequest(request: {
  category?: string | null;
  targetDepartment?: string | null;
}): boolean {
  const target = (request.targetDepartment || "").trim().toLowerCase();
  return (
    isLegalCategory(request.category) ||
    isMarketingCategory(request.category) ||
    target === "legal" ||
    target === "marketing"
  );
}

export function isLegalRequest(request: {
  category?: string | null;
  targetDepartment?: string | null;
}): boolean {
  const target = (request.targetDepartment || "").trim().toLowerCase();
  return isLegalCategory(request.category) || target === "legal";
}

export function isMarketingRequest(request: {
  category?: string | null;
  targetDepartment?: string | null;
}): boolean {
  const target = (request.targetDepartment || "").trim().toLowerCase();
  return isMarketingCategory(request.category) || target === "marketing";
}

export function providerRequestCategory(request: {
  category: string | null;
  serviceType: string;
  metadata?: unknown;
  targetDepartment?: string | null;
}): string {
  const normalized = normalizeCategoryAlias(request.category);
  const lower = normalized.toLowerCase();
  if (lower.startsWith("legal_") || lower.startsWith("legal-")) {
    return lower.replace(/-/g, "_");
  }
  if (lower !== "legal" && (request.targetDepartment || "").toLowerCase() !== "legal") {
    return normalized || "other";
  }
  const metadata = metadataRecord(request.metadata);
  return (
    rules.find(
      (rule) =>
        rule.pattern.test(request.serviceType || "") || metadata[rule.metadata],
    )?.category || "legal_other"
  );
}

// The same classification must run before pagination so counts and branch grants agree.
export const providerCategoryExpression = `CASE
  WHEN LOWER(COALESCE(request.category::text, '')) IN ('legal_disputes', 'legal-disputes') THEN 'legal_disputes'
  WHEN LOWER(COALESCE(request.category::text, '')) IN ('legal_contracts', 'legal-contracts') THEN 'legal_contracts'
  WHEN LOWER(COALESCE(request.category::text, '')) IN ('legal_documentation', 'legal-documentation') THEN 'legal_documentation'
  WHEN LOWER(COALESCE(request.category::text, '')) IN ('legal_other', 'legal-other') THEN 'legal_other'
  WHEN LOWER(COALESCE(request.category::text, '')) NOT IN ('legal', 'legalservices', 'legal_services', 'legal-services')
    AND COALESCE(request."targetDepartment"::text, '') IS DISTINCT FROM 'legal'
    THEN COALESCE(NULLIF(request.category::text, ''), 'other')
  ${rules
    .map(
      (rule) => `WHEN (COALESCE(request."serviceType", '') ~ '${rule.pattern.source}' OR
    COALESCE(request.metadata -> '${rule.metadata}', 'null'::jsonb) NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)) THEN '${rule.category}'`,
    )
    .join("\n  ")}
  ELSE 'legal_other' END`;

export const GENERAL_EXCLUDE_MARKETING_LEGAL_SQL = `(
  COALESCE(request."targetDepartment"::text, '') NOT IN ('legal', 'marketing')
  AND LOWER(COALESCE(request.category::text, '')) NOT IN (
    'legal', 'marketing', 'legalservices', 'legal_services', 'legal-services',
    'marketingservices', 'marketing_services', 'marketing-services',
    'digital_marketing', 'digital-marketing', 'digitalmarketing'
  )
  AND NOT starts_with(LOWER(COALESCE(request.category::text, '')), 'legal_')
  AND NOT starts_with(LOWER(COALESCE(request.category::text, '')), 'legal-')
  AND NOT starts_with(LOWER(COALESCE(request.category::text, '')), 'marketing_')
  AND NOT starts_with(LOWER(COALESCE(request.category::text, '')), 'marketing-')
)`;

export const MARKETING_SCOPE_SQL = `(
  COALESCE(request."targetDepartment"::text, '') = 'marketing'
  OR LOWER(COALESCE(request.category::text, '')) IN (
    'marketing', 'marketingservices', 'marketing_services', 'marketing-services',
    'digital_marketing', 'digital-marketing', 'digitalmarketing'
  )
  OR starts_with(LOWER(COALESCE(request.category::text, '')), 'marketing_')
  OR starts_with(LOWER(COALESCE(request.category::text, '')), 'marketing-')
)`;

export const LEGAL_SCOPE_SQL = `(
  COALESCE(request."targetDepartment"::text, '') = 'legal'
  OR LOWER(COALESCE(request.category::text, '')) IN (
    'legal', 'legalservices', 'legal_services', 'legal-services'
  )
  OR starts_with(LOWER(COALESCE(request.category::text, '')), 'legal_')
  OR starts_with(LOWER(COALESCE(request.category::text, '')), 'legal-')
)`;
