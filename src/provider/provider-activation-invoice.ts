import { PROVIDER_USER_SELECT } from "./provider-activation";
import { BadRequestException } from "@nestjs/common";
import { EntityManager } from "typeorm";
import { Invoice, InvoiceStatus } from "../financial/entities/invoice.entity";
import { User } from "../user/user-entity";
import type { ProviderProfile } from "./provider-profile";

export const PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE =
  "ProviderActivation";

/**
 * Validates and locks the provider user linked to a ProviderActivation invoice.
 * Callers MUST acquire User lock before Invoice lock when locking both rows in
 * a transaction (consistent User -> Invoice lock order across issuance, wallet,
 * and gateway).
 */
export async function prepareProviderActivationInvoice(
  manager: EntityManager,
  invoice: Invoice,
  lock = true,
  alreadyLockedUser?: User | null,
): Promise<User | null> {
  if (invoice.referenceType !== PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE) {
    return null;
  }
  if (!invoice.referenceId || !invoice.userId) {
    throw new BadRequestException("Invalid provider activation invoice reference");
  }
  if (invoice.status !== InvoiceStatus.UNPAID) {
    throw new BadRequestException("Activation invoice is no longer payable");
  }

  const user =
    alreadyLockedUser ??
    (await manager.findOne(User, {
      select: PROVIDER_USER_SELECT,
      where: { id: invoice.userId },
      ...(lock ? { lock: { mode: "pessimistic_write" as const } } : {}),
    }));

  if (!user || user.isActive === false) {
    throw new BadRequestException("Provider account is unavailable");
  }

  const profile = user.providerProfile;
  if (!profile) {
    throw new BadRequestException("Provider profile not found for invoice");
  }
  if (
    profile.archivedAt ||
    ["rejected", "suspended"].includes(profile.status)
  ) {
    throw new BadRequestException(
      "Activation invoice cannot be applied to a rejected, suspended, or archived application",
    );
  }
  if (!profile.applicationId || profile.applicationId !== invoice.referenceId) {
    throw new BadRequestException("Stale or superseded activation invoice");
  }
  if (!profile.activationInvoiceId || profile.activationInvoiceId !== invoice.id) {
    throw new BadRequestException("Replaced or inactive activation invoice");
  }

  const expectedFee = Number(profile.activationFee);
  const invoiceTotal = Number(invoice.total);
  if (
    !Number.isFinite(expectedFee) ||
    expectedFee <= 0 ||
    !Number.isFinite(invoiceTotal) ||
    invoiceTotal <= 0 ||
    Math.round(expectedFee * 100) !== Math.round(invoiceTotal * 100)
  ) {
    throw new BadRequestException(
      "Activation invoice amount does not match the required fee",
    );
  }

  return user;
}

/**
 * Records verified activation fee payment on the provider profile without
 * ever promoting review status or overriding rejection/suspension.
 * Must be called inside the same transaction BEFORE Invoice.status -> PAID.
 */
export async function fulfillProviderActivationInvoice(
  manager: EntityManager,
  invoice: Invoice,
  alreadyLockedUser?: User | null,
): Promise<User | null> {
  if (invoice.referenceType !== PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE) {
    return null;
  }

  const user = await prepareProviderActivationInvoice(
    manager,
    invoice,
    true,
    alreadyLockedUser,
  );
  if (!user || !user.providerProfile) {
    return null;
  }

  const profile: ProviderProfile = {
    ...user.providerProfile,
    activationPaidAt:
      user.providerProfile.activationPaidAt || new Date().toISOString(),
  };
  user.providerProfile = profile;
  await manager.save(User, user);
  return user;
}
