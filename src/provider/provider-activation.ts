import type {
  ProviderActivationState,
  ProviderProfile,
} from "./provider-profile";

export interface ProviderUserState {
  isActive?: boolean;
  nafathVerifiedAt?: Date | string | null;
}

/**
 * Identity proof comes exclusively from the server's verified Nafath callback.
 * Never alters administrative review status, grants, or account roles.
 */
export function markProviderIdentityVerified(
  profile: ProviderProfile | null | undefined,
): ProviderProfile | null | undefined {
  if (!profile) return profile;
  return {
    ...profile,
    identityVerified: true,
  };
}

export function requiresActivationPayment(
  profile: Partial<ProviderProfile> | null | undefined,
): boolean {
  return (
    typeof profile?.activationFee === "number" &&
    Number.isFinite(profile.activationFee) &&
    profile.activationFee > 0
  );
}

export function computeActivationState(
  profile: ProviderProfile | null | undefined,
  user: ProviderUserState,
  paidActivationInvoiceVerified = true,
): ProviderActivationState {
  if (!profile) return "pending_review";
  if (
    user.isActive === false ||
    Boolean(profile.archivedAt) ||
    profile.status === "suspended"
  ) {
    return "suspended";
  }
  if (profile.status === "rejected") {
    return "rejected";
  }
  if (profile.status !== "approved") {
    return "pending_review";
  }
  if (profile.onboardingVersion === 2 && !user.nafathVerifiedAt) {
    return "identity_required";
  }
  if (
    requiresActivationPayment(profile) &&
    (!profile.activationPaidAt || !paidActivationInvoiceVerified)
  ) {
    return "payment_required";
  }
  return "active";
}

export function resolveEffectiveCommissionPercent(
  profile: Partial<ProviderProfile> | null | undefined,
  defaultCommissionPercent: number,
): number | undefined {
  if (profile?.agreementType === "fixed") return undefined;
  if (
    typeof profile?.agreementValue === "number" &&
    Number.isFinite(profile.agreementValue)
  ) {
    return profile.agreementValue;
  }
  return defaultCommissionPercent;
}

export function projectProviderProfile(
  profile: ProviderProfile | null | undefined,
  user: ProviderUserState,
  defaultCommissionPercent: number,
  paidActivationInvoiceVerified = true,
): ProviderProfile | null {
  if (!profile) return null;
  const effectiveCommissionPercent = resolveEffectiveCommissionPercent(
    profile,
    defaultCommissionPercent,
  );
  return {
    ...profile,
    identityVerified: Boolean(user.nafathVerifiedAt),
    activationState: computeActivationState(
      profile,
      user,
      paidActivationInvoiceVerified,
    ),
    ...(effectiveCommissionPercent !== undefined
      ? { effectiveCommissionPercent }
      : {}),
  };
}

export function sanitizeDepartmentMemberProfile(
  profile: ProviderProfile,
  user: ProviderUserState,
  defaultCommissionPercent: number,
  paidActivationInvoiceVerified = true,
): Partial<ProviderProfile> {
  const projected = projectProviderProfile(
    profile,
    user,
    defaultCommissionPercent,
    paidActivationInvoiceVerified,
  )!;
  return {
    onboardingVersion: projected.onboardingVersion,
    destination: projected.destination,
    status: projected.status,
    kind: projected.kind,
    city: projected.city,
    deliveryModes: projected.deliveryModes,
    categories: projected.categories,
    services: projected.services,
    specializationId: projected.specializationId,
    specializationTitle: projected.specializationTitle,
    identityVerified: projected.identityVerified,
    activationState: projected.activationState,
  };
}

// The profile is select:false on User; every locked onboarding read must opt in.
export const PROVIDER_USER_SELECT = {
  id: true, email: true, firstName: true, lastName: true, phone: true,
  city: true, role: true, isActive: true, nationalId: true, isVerified: true,
  nafathVerifiedAt: true, providerProfile: true,
} as const;
