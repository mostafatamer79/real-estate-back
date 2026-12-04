export type DeliveryMode = "online" | "in_person";
export type ProviderDestination = "services" | "marketing" | "legal";
export type ProviderActivationState =
  | "pending_review"
  | "rejected"
  | "suspended"
  | "identity_required"
  | "payment_required"
  | "active";

export interface ServiceGrant {
  category: string;
  service: string;
}

export interface ProviderProfile {
  onboardingVersion?: 2;
  applicationId?: string;
  source?: "invitation" | "public";
  destination?: ProviderDestination;
  invitationId?: string;
  invitedBy?: string;
  status: "pending" | "approved" | "rejected" | "suspended";
  kind: "general" | "notary";
  city: string;
  registrationAnswers?: Record<string, string>;
  registrationFields?: { id: string; label: string }[];
  specializationId?: string;
  specializationTitle?: string;
  archivedAt?: string;
  deliveryModes: DeliveryMode[];
  requestedCategories: string[];
  requestedServices?: ServiceGrant[];
  categories: string[];
  services?: ServiceGrant[];
  licenseNumber?: string;
  licenseDocument?: string;
  /** Gregorian calendar dates (YYYY-MM-DD); absent on legacy profiles. */
  licenseIssueDate?: string;
  licenseExpiryDate?: string;
  notes?: string;
  reviewNote?: string;
  agreementType?: "fixed" | "percentage";
  agreementValue?: number;
  minOffer?: number;
  maxOffer?: number;
  activationFee?: number;
  activationInvoiceId?: string;
  activationPaidAt?: string;
  identityVerified?: boolean;
  activationState?: ProviderActivationState;
  effectiveCommissionPercent?: number;
  submittedAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
}

export interface ProviderOffer {
  providerId: string;
  amount: number;
  deliveryMode: DeliveryMode;
  note: string;
  createdAt: string;
  commission: number;
  commissionPercent?: number;
  netEarnings?: number;
}
