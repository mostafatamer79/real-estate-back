import { PROVIDER_USER_SELECT } from "./provider-activation";
import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, EntityManager, In, IsNull, Not, Repository } from "typeorm";
import { Invoice, InvoiceStatus } from "../financial/entities/invoice.entity";
import { MailService } from "../mail/mail.service";
import {
  Notification,
  NotificationType,
} from "../notification/notification.entity";
import {
  ClientDecision,
  ServiceRequest,
  ServiceStatus,
} from "../service/service-request.entity";
import { departmentAccess } from "../service/department-access";
import { SettingsService } from "../settings/settings.service";
import { Role, User } from "../user/user-entity";
import {
  computeActivationState,
  projectProviderProfile,
  requiresActivationPayment,
  resolveEffectiveCommissionPercent,
  sanitizeDepartmentMemberProfile,
} from "./provider-activation";
import { PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE } from "./provider-activation-invoice";
import {
  providerRegistrationFields,
  providerSpecializations,
} from "./provider-catalog";
import {
  GENERAL_EXCLUDE_MARKETING_LEGAL_SQL,
  isDepartmentOnlyRequest,
  isLegalCategory,
  isLegalRequest,
  isMarketingCategory,
  isMarketingRequest,
  LEGAL_SCOPE_SQL,
  MARKETING_SCOPE_SQL,
  providerCategoryExpression,
  providerRequestCategory,
} from "./provider-category";
import { ProviderInvitationsService } from "./provider-invitations.service";
import { metadataRecord, providerMetadata } from "./provider-metadata";
import {
  assertProviderCanOffer,
  contactIsUnlocked,
  hasServiceGrant,
  normalizeServiceGrants,
  providerDeliveryModes,
  providerLicenseExpired,
  validCategorySlug,
  validLicenseDocument,
  validMoney,
  validateProviderLicenseDates,
  validateProviderReview,
} from "./provider-policy";
import type {
  DeliveryMode,
  ProviderDestination,
  ProviderOffer,
  ProviderProfile,
  ServiceGrant,
} from "./provider-profile";
import type {
  CreateProviderInvitationDto,
  ProviderApplicationDto,
  ProviderReviewDto,
} from "./provider.dto";

export { providerRequestCategory } from "./provider-category";

const modes = new Set(["online", "in_person"]);
const text = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

@Injectable()
export class ProviderService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(ServiceRequest)
    private readonly requests: Repository<ServiceRequest>,
    @InjectRepository(Invoice) private readonly invoices: Repository<Invoice>,
    private readonly dataSource: DataSource,
    private readonly settings: SettingsService,
    @Optional() private readonly invitations?: ProviderInvitationsService,
    @Optional() private readonly mailService?: MailService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  createInvitation(adminId: string, input: CreateProviderInvitationDto) {
    if (!this.invitations) {
      throw new BadRequestException("Provider invitations are unavailable");
    }
    return this.invitations.createInvitation(adminId, input);
  }

  listInvitations(page = 1) {
    if (!this.invitations) {
      throw new BadRequestException("Provider invitations are unavailable");
    }
    return this.invitations.list(page);
  }

  resendInvitation(id: string, adminId: string) {
    if (!this.invitations) {
      throw new BadRequestException("Provider invitations are unavailable");
    }
    return this.invitations.resend(id, adminId);
  }

  validateInvitation(token: unknown) {
    if (!this.invitations) {
      throw new BadRequestException("Provider invitations are unavailable");
    }
    return this.invitations.validatePublic(token);
  }

  private resolveFrontendUrl(): string {
    const explicit =
      this.configService?.get<string>("FRONTEND_URL") ||
      this.configService?.get<string>("PUBLIC_BASE_URL") ||
      this.configService
        ?.get<string>("CORS_ORIGIN")
        ?.split(",")
        .map((s) => s.trim())
        .find(Boolean) ||
      process.env.FRONTEND_URL ||
      process.env.PUBLIC_BASE_URL;
    return (explicit || "http://localhost:3000").replace(/\/+$/, "");
  }

  private async account(id: string) {
    const user = await this.users.findOne({
      where: { id },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        phone: true,
        email: true,
        city: true,
        role: true,
        isActive: true,
        providerProfile: true,
        nafathVerifiedAt: true,
      },
    });
    if (!user) throw new NotFoundException("User not found");
    return user;
  }

  private isMatchingPaidActivationInvoice(
    userId: string,
    profile: ProviderProfile,
    invoice: Invoice | null | undefined,
  ): boolean {
    if (!requiresActivationPayment(profile)) return true;
    if (!profile.activationPaidAt || !profile.activationInvoiceId || !profile.applicationId) {
      return false;
    }
    if (!invoice) return false;
    return (
      invoice.id === profile.activationInvoiceId &&
      invoice.status === InvoiceStatus.PAID &&
      invoice.userId === userId &&
      invoice.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE &&
      invoice.referenceId === profile.applicationId &&
      Math.round(Number(invoice.total) * 100) ===
        Math.round(Number(profile.activationFee) * 100)
    );
  }

  private async verifyActivationInvoicePaid(
    userId: string,
    profile: ProviderProfile | null | undefined,
  ): Promise<boolean> {
    if (!profile || !requiresActivationPayment(profile)) return true;
    if (!profile.activationPaidAt || !profile.activationInvoiceId || !profile.applicationId) {
      return false;
    }
    const invoice = await this.invoices.findOne({
      where: { id: profile.activationInvoiceId },
    });
    return this.isMatchingPaidActivationInvoice(userId, profile, invoice);
  }

  private async verifyActivationInvoicesBatch(
    users: User[],
  ): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const invoiceIds = [
      ...new Set(
        users
          .map((u) => u.providerProfile)
          .filter(
            (p): p is ProviderProfile =>
              Boolean(p && requiresActivationPayment(p) && p.activationInvoiceId),
          )
          .map((p) => p.activationInvoiceId!),
      ),
    ];
    let byId = new Map<string, Invoice>();
    if (invoiceIds.length > 0 && typeof this.invoices?.find === "function") {
      const rows = await this.invoices.find({
        where: { id: In(invoiceIds) },
      });
      byId = new Map(rows.map((inv) => [inv.id, inv]));
    }
    for (const user of users) {
      const profile = user.providerProfile;
      if (!profile || !requiresActivationPayment(profile)) {
        result.set(user.id, true);
      } else {
        const inv = profile.activationInvoiceId
          ? byId.get(profile.activationInvoiceId)
          : undefined;
        result.set(
          user.id,
          this.isMatchingPaidActivationInvoice(user.id, profile, inv),
        );
      }
    }
    return result;
  }

  private async assertProviderReady(account: User): Promise<ProviderProfile> {
    const profile = account.providerProfile;
    if (!profile) {
      throw new ForbiddenException("Provider approval is required");
    }
    const paidVerified = await this.verifyActivationInvoicePaid(
      account.id,
      profile,
    );
    const state = computeActivationState(profile, account, paidVerified);
    if (state === "active") return profile;
    if (state === "identity_required") {
      throw new ForbiddenException("Nafath identity verification is required");
    }
    if (state === "payment_required") {
      throw new ForbiddenException("Activation invoice payment is required");
    }
    if (state === "suspended") {
      throw new ForbiddenException("Provider account is suspended");
    }
    if (state === "rejected") {
      throw new ForbiddenException("Provider application was rejected");
    }
    throw new ForbiddenException("Provider approval is required");
  }

  async specializations() {
    const setting = await this.settings.findOne("provider_specializations");
    if (!setting?.value) return [];
    try {
      return providerSpecializations(JSON.parse(setting.value));
    } catch {
      return [];
    }
  }

  async registrationFields() {
    const setting = await this.settings.findOne("provider_registration_fields");
    try {
      return providerRegistrationFields(JSON.parse(setting?.value || "[]"));
    } catch {
      return [];
    }
  }

  async saveRegistrationFields(input: unknown) {
    const fields = providerRegistrationFields(input);
    await this.settings.setSetting(
      "provider_registration_fields",
      JSON.stringify(fields),
      "Provider registration fields",
    );
    return fields;
  }

  async saveSpecializations(input: unknown) {
    const items = providerSpecializations(input);
    await this.settings.setSetting(
      "provider_specializations",
      JSON.stringify(items),
      "Provider specializations",
    );
    return items;
  }

  async sendNotice(id: string, message: unknown) {
    const account = await this.account(id);
    if (!account.providerProfile)
      throw new BadRequestException("No provider application");
    const content = text(message, 2000);
    if (!content) throw new BadRequestException("Enter notification text");
    await this.dataSource.transaction((manager) =>
      manager.save(Notification, {
        userId: id,
        type: NotificationType.SYSTEM,
        title: "إشعار من إدارة المزودين",
        message: content,
      }),
    );
    return { sent: true };
  }

  async accountAction(
    id: string,
    action: "activate" | "restrict" | "archive",
    adminId: string,
    note?: string,
  ) {
    if (!["activate", "restrict", "archive"].includes(action))
      throw new BadRequestException("Invalid account action");
    const account = await this.account(id);
    if (!account.providerProfile)
      throw new BadRequestException("No provider application");
    if (account.role === Role.ADMIN)
      throw new BadRequestException(
        "Administrator account cannot be changed here",
      );
    const profile = { ...account.providerProfile };
    if (action === "archive") {
      profile.status = "suspended";
      profile.archivedAt = new Date().toISOString();
    }
    if (action === "activate") delete profile.archivedAt;
    await this.dataSource.transaction(async (manager) => {
      await manager.update(User, id, {
        isActive: action === "activate",
        providerProfile: profile,
      });
      await manager.save(Notification, {
        userId: id,
        type: NotificationType.SYSTEM,
        title: "حالة حساب مزود الخدمة",
        message:
          text(note, 2000) ||
          {
            activate:
              "تم تفعيل حسابك. اعتماد صلاحياتك يخضع لقرار مراجعة المزود.",
            restrict: "تم تقييد حسابك. يرجى التواصل مع الإدارة.",
            archive: "تمت أرشفة حسابك مع الاحتفاظ بالطلبات والسجلات المالية.",
          }[action],
        data: { providerAccountAction: action, adminId },
      });
    });
    return { isActive: action === "activate", providerProfile: profile };
  }

  async mine(id: string) {
    const [account, controls] = await Promise.all([
      this.account(id),
      this.getControls(),
    ]);
    if (!account.providerProfile) return null;
    const paidVerified = await this.verifyActivationInvoicePaid(
      id,
      account.providerProfile,
    );
    return projectProviderProfile(
      account.providerProfile,
      account,
      controls.defaultCommissionPercent,
      paidVerified,
    );
  }

  async apply(id: string, input: ProviderApplicationDto) {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new BadRequestException("Invalid provider application");
    const account = await this.account(id);
    const city = text(input.city, 100);
    if (!city) {
      throw new BadRequestException("Enter city");
    }

    const destination: ProviderDestination =
      input.destination ??
      account.providerProfile?.destination ??
      (input.kind === "notary" ? "legal" : "services");
    if (!["services", "marketing", "legal"].includes(destination)) {
      throw new BadRequestException("Invalid provider destination");
    }

    const requestedServices: ServiceGrant[] =
      input.requestedServices !== undefined
        ? normalizeServiceGrants(input.requestedServices)
        : Array.isArray(account.providerProfile?.requestedServices) &&
            account.providerProfile.status === "pending"
          ? account.providerProfile.requestedServices
          : [];

    const rawCategories = Array.isArray(input.requestedCategories)
      ? input.requestedCategories
      : [];
    if (
      rawCategories.length > 30 ||
      rawCategories.some((c) => !validCategorySlug(c))
    ) {
      throw new BadRequestException("Invalid requested categories");
    }
    const requestedCategories = [
      ...new Set([
        ...rawCategories,
        ...requestedServices.map((item) => item.category),
      ]),
    ];

    if (
      (account.providerProfile?.destination && account.providerProfile.destination !== destination) ||
      (input.kind === "notary" && destination !== "legal") ||
      (destination === "legal" && requestedCategories.some(c => !isLegalCategory(c))) ||
      (destination === "marketing" && requestedCategories.some(c => !isMarketingCategory(c)))
    ) {
      throw new BadRequestException("Provider details do not match the application destination");
    }

    if (destination === "services") {
      if (!requestedCategories.length || !requestedServices.length) {
        throw new BadRequestException(
          "Select at least one general service category and service",
        );
      }
      if (
        requestedCategories.some(
          (c) => isLegalCategory(c) || isMarketingCategory(c),
        )
      ) {
        throw new BadRequestException(
          "General service applications cannot include legal or marketing categories",
        );
      }
    }

    const deliveryModes = Array.isArray(input.deliveryModes)
      ? [...new Set(input.deliveryModes)]
      : [];
    if (
      !deliveryModes.length ||
      deliveryModes.some((mode) => !modes.has(String(mode)))
    )
      throw new BadRequestException("Select an available delivery mode");
    if (input.kind !== "general" && input.kind !== "notary")
      throw new BadRequestException("Invalid provider type");
    const licenseDocument = text(input.licenseDocument, 2048);
    if (licenseDocument && !validLicenseDocument(licenseDocument))
      throw new BadRequestException("Invalid license document URL");
    const licenseDates = {
      licenseIssueDate:
        input.licenseIssueDate === undefined
          ? account.providerProfile?.licenseIssueDate
          : input.licenseIssueDate,
      licenseExpiryDate:
        input.licenseExpiryDate === undefined
          ? account.providerProfile?.licenseExpiryDate
          : input.licenseExpiryDate,
    };
    validateProviderLicenseDates(licenseDates);
    // Department applications do not use the general service picker.
    // Match questions against the destination without granting any services.
    const fieldCategories = destination === "services" ? requestedCategories : [destination];
    const unchangedSpecialization =
      input.specializationId &&
      input.specializationId === account.providerProfile?.specializationId &&
      requestedCategories.length ===
        account.providerProfile.requestedCategories.length &&
      requestedCategories.every((category) =>
        account.providerProfile!.requestedCategories.includes(category),
      );
    const specialization = input.specializationId
      ? (await this.specializations()).find(
          (item) => item.id === input.specializationId && item.enabled,
        ) ||
        (unchangedSpecialization
          ? {
              id: input.specializationId,
              title:
                account.providerProfile!.specializationTitle ||
                input.specializationId,
              categories: account.providerProfile!.requestedCategories,
              enabled: false,
            }
          : undefined)
      : undefined;
    if (
      input.specializationId &&
      (!specialization ||
        fieldCategories.some(
          (category) =>
            specialization.categories.length &&
            !specialization.categories.some(
              (root) => category === root || category.startsWith(root + "_"),
            ),
        ))
    )
      throw new BadRequestException(
        "Select a provider type matching the requested categories",
      );
    if (account.providerProfile?.archivedAt)
      throw new ConflictException(
        "Contact the administrator to restore this provider account",
      );
    const registrationFields = (await this.registrationFields()).filter(
      (field) =>
        field.enabled &&
        (!field.categories.length ||
          fieldCategories.some((category) =>
            field.categories.some(
              (root) =>
                category === root ||
                category.startsWith(root + "_") ||
                root.startsWith(category + "_"),
            ),
          )),
    );
    const registrationAnswers: Record<string, string> = {
      ...account.providerProfile?.registrationAnswers,
    };
    for (const field of registrationFields) {
      const raw = input.registrationAnswers?.[field.id];
      if (raw !== undefined && typeof raw !== "string")
        throw new BadRequestException("Invalid provider answer");
      const answer = text(raw, 2000);
      if (field.required && !answer)
        throw new BadRequestException(
          "Required provider field: " + field.label,
        );
      if (answer && field.type === "number" && !Number.isFinite(Number(answer)))
        throw new BadRequestException("Enter a valid number: " + field.label);
      if (answer) registrationAnswers[field.id] = answer;
      else delete registrationAnswers[field.id];
    }
    if (!account.isActive && account.isActive !== undefined)
      throw new ForbiddenException("Provider account is restricted");
    if (
      account.providerProfile &&
      ["suspended", "rejected"].includes(account.providerProfile.status)
    ) {
      throw new ForbiddenException(
        "Contact the administrator to restore this provider account",
      );
    }
    if (
      input.kind === "notary" &&
      (!text(input.licenseNumber, 100) || !licenseDocument)
    ) {
      throw new BadRequestException(
        "Notary license number and document are required",
      );
    }
    if (account.providerProfile?.status === "approved")
      throw new ConflictException(
        "Contact the administrator to change an approved provider profile",
      );

    const controls = await this.getControls();

    return this.dataSource.transaction(async (manager) => {
      // Serialize with the Nafath callback and account restrictions on the same user row.
      const current = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
        where: { id },
        lock: { mode: "pessimistic_write" },
      });
      if (
        !current ||
        current.isActive === false ||
        current.providerProfile?.archivedAt ||
        ["approved", "rejected", "suspended"].includes(
          current.providerProfile?.status || "",
        )
      ) {
        throw new ConflictException(
          "Provider account changed; refresh before saving",
        );
      }

      const prior = current.providerProfile;
      let claimedInvitation:
        | { id: string; invitedBy: string; destination: ProviderDestination }
        | undefined;

      if (input.invitationToken) {
        if (!this.invitations) {
          throw new BadRequestException("Provider invitations are unavailable");
        }
        const alreadyClaimedSame =
          prior?.status === "pending" &&
          prior.source === "invitation" &&
          prior.invitationId;
        if (alreadyClaimedSame) {
          // Validate without re-consuming if they are updating an already-claimed pending profile.
          const pub = await this.invitations
            .validatePublic(input.invitationToken)
            .catch(() => null);
          if (pub && input.destination && pub.destination !== input.destination) {
            throw new BadRequestException(
              "Application destination does not match invitation destination",
            );
          }
        } else {
          const claimed = await this.invitations.claimForApplication(
            manager,
            input.invitationToken,
            id,
            current.email,
          );
          if (input.destination && claimed.destination !== input.destination) {
            throw new BadRequestException(
              "Application destination does not match invitation destination",
            );
          }
          claimedInvitation = {
            id: claimed.id,
            invitedBy: claimed.invitedBy,
            destination: claimed.destination,
          };
        }
      }

      if (
        (prior?.destination && prior.destination !== destination) ||
        (claimedInvitation && claimedInvitation.destination !== destination)
      ) {
        throw new BadRequestException("Application destination changed; refresh before saving");
      }

      const profile: ProviderProfile = {
        onboardingVersion: 2,
        applicationId: prior?.applicationId || randomUUID(),
        source: claimedInvitation ? "invitation" : prior?.source || "public",
        destination,
        invitationId: claimedInvitation?.id ?? prior?.invitationId,
        invitedBy: claimedInvitation?.invitedBy ?? prior?.invitedBy,
        status: "pending",
        kind: input.kind,
        registrationAnswers,
        registrationFields: [
          ...new Map(
            [
              ...(prior?.registrationFields || []),
              ...registrationFields.map(({ id: fid, label }) => ({
                id: fid,
                label,
              })),
            ].map((field) => [field.id, field]),
          ).values(),
        ],
        specializationId: specialization?.id,
        specializationTitle: specialization?.title,
        city,
        deliveryModes,
        requestedCategories,
        requestedServices,
        categories: [],
        services: [],
        licenseNumber: text(input.licenseNumber, 100),
        licenseDocument,
        ...licenseDates,
        notes: text(input.notes, 2000),
        identityVerified: Boolean(current.nafathVerifiedAt),
        ...(prior?.activationFee !== undefined
          ? { activationFee: prior.activationFee }
          : {}),
        ...(prior?.activationInvoiceId
          ? { activationInvoiceId: prior.activationInvoiceId }
          : {}),
        ...(prior?.activationPaidAt
          ? { activationPaidAt: prior.activationPaidAt }
          : {}),
        submittedAt: new Date().toISOString(),
      };

      await manager.update(User, id, { providerProfile: profile });
      const paidVerified = await this.verifyActivationInvoicePaid(id, profile);
      return projectProviderProfile(
        profile,
        current,
        controls.defaultCommissionPercent,
        paidVerified,
      )!;
    });
  }

  async list(page = 1) {
    const [items, total] = await this.users.findAndCount({
      where: { providerProfile: Not(IsNull()) },
      order: { createAt: "DESC" },
      take: 30,
      skip: (page - 1) * 30,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        providerProfile: true,
        isActive: true,
        nafathVerifiedAt: true,
      },
    });
    const [controls, paidMap] = await Promise.all([
      this.getControls(),
      this.verifyActivationInvoicesBatch(items),
    ]);
    return {
      items: items.map((user) => ({
        ...user,
        providerProfile: projectProviderProfile(
          user.providerProfile,
          user,
          controls.defaultCommissionPercent,
          paidMap.get(user.id) ?? false,
        ),
      })),
      total,
      page,
    };
  }

  private async upsertActivationInvoiceTx(
    manager: EntityManager,
    account: User,
    profile: ProviderProfile,
    amount: number,
    description: string | undefined,
  ): Promise<{ invoiceId: string; total: number; created: boolean }> {
    if (!validMoney(amount) || amount <= 0) {
      throw new BadRequestException(
        "Activation fee must be greater than zero",
      );
    }
    if (
      profile.archivedAt ||
      ["rejected", "suspended"].includes(profile.status)
    ) {
      throw new ConflictException(
        "Cannot issue an activation invoice for a rejected, suspended, or archived provider",
      );
    }
    const applicationId = profile.applicationId || randomUUID();
    profile.applicationId = applicationId;

    const existing = await manager.find(Invoice, {
      where: {
        userId: account.id,
        referenceType: PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE,
      },
      lock: { mode: "pessimistic_write" },
      order: { createdAt: "DESC" },
    });

    const alreadyPaid =
      profile.activationPaidAt ||
      existing.some(
        (inv) =>
          inv.referenceId === applicationId &&
          inv.status === InvoiceStatus.PAID,
      );
    if (alreadyPaid) {
      const matchingPaid = existing.find(
        (inv) =>
          inv.id === profile.activationInvoiceId &&
          inv.referenceId === applicationId &&
          inv.status === InvoiceStatus.PAID &&
          Math.round(Number(inv.total) * 100) === Math.round(amount * 100),
      );
      if (matchingPaid) {
        return {
          invoiceId: matchingPaid.id,
          total: Number(matchingPaid.total),
          created: false,
        };
      }
      throw new ConflictException("Activation fee has already been paid");
    }

    const cleanDescription =
      text(description, 500) || "رسوم تفعيل حساب مزود الخدمة";

    const matchingUnpaid = existing.find(
      (inv) =>
        inv.referenceId === applicationId &&
        inv.status === InvoiceStatus.UNPAID &&
        Math.round(Number(inv.total) * 100) === Math.round(amount * 100) &&
        (description === undefined || inv.description === cleanDescription),
    );
    if (matchingUnpaid) {
      for (const inv of existing) {
        if (
          inv.id !== matchingUnpaid.id &&
          [InvoiceStatus.UNPAID, InvoiceStatus.DRAFT].includes(inv.status)
        ) {
          inv.status = InvoiceStatus.CANCELLED;
          await manager.save(Invoice, inv);
        }
      }
      profile.activationFee = amount;
      profile.activationInvoiceId = matchingUnpaid.id;
      delete profile.activationPaidAt;
      return {
        invoiceId: matchingUnpaid.id,
        total: Number(matchingUnpaid.total),
        created: false,
      };
    }

    for (const inv of existing) {
      if ([InvoiceStatus.UNPAID, InvoiceStatus.DRAFT].includes(inv.status)) {
        inv.status = InvoiceStatus.CANCELLED;
        await manager.save(Invoice, inv);
      }
    }

    const invoice = await manager.save(
      Invoice,
      manager.create(Invoice, {
        userId: account.id,
        referenceType: PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE,
        referenceId: applicationId,
        status: InvoiceStatus.UNPAID,
        amount,
        total: amount,
        tax: 0,
        serviceFee: 0,
        description: cleanDescription,
      }),
    );

    profile.activationFee = amount;
    profile.activationInvoiceId = invoice.id;
    delete profile.activationPaidAt;

    await manager.save(Notification, {
      userId: account.id,
      type: NotificationType.SYSTEM,
      title: "فاتورة تفعيل حساب مزود الخدمة",
      message: `تم إصدار فاتورة تفعيل بمبلغ ${amount.toFixed(2)} ريال. يمكنك السداد من المحفظة.`,
      data: {
        invoiceId: invoice.id,
        referenceType: PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE,
        url: "/wallet?tab=invoices",
      },
    });

    return {
      invoiceId: invoice.id,
      total: Number(invoice.total),
      created: true,
    };
  }

  private async cancelUnpaidActivationInvoicesTx(
    manager: EntityManager,
    userId: string,
  ) {
    const existing = await manager.find(Invoice, {
      where: {
        userId,
        referenceType: PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE,
      },
      lock: { mode: "pessimistic_write" },
    });
    for (const inv of existing) {
      if ([InvoiceStatus.UNPAID, InvoiceStatus.DRAFT].includes(inv.status)) {
        inv.status = InvoiceStatus.CANCELLED;
        await manager.save(Invoice, inv);
      }
    }
  }

  async issueActivationInvoice(
    id: string,
    input: { amount: number; description?: string },
  ): Promise<{ invoiceId: string; total: number }> {
    if (!validMoney(input?.amount) || input.amount <= 0) {
      throw new BadRequestException(
        "Enter a positive activation fee with at most two decimals",
      );
    }
    const { invoiceId, total, created, email } =
      await this.dataSource.transaction(async (manager) => {
        const account = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
          where: { id },
          lock: { mode: "pessimistic_write" },
        });
        if (!account) throw new NotFoundException("User not found");
        if (!account.providerProfile) {
          throw new BadRequestException("No provider application");
        }
        const profile: ProviderProfile = { ...account.providerProfile };
        const issued = await this.upsertActivationInvoiceTx(
          manager,
          account,
          profile,
          input.amount,
          input.description,
        );
        await manager.update(User, id, { providerProfile: profile });
        return { ...issued, email: account.email };
      });

    if (created && email && this.mailService) {
      await this.mailService.sendProviderActivationInvoiceEmail({
        to: email,
        walletUrl: `${this.resolveFrontendUrl()}/wallet?tab=invoices`,
        amount: total,
        description: input.description,
      });
    }

    return { invoiceId, total };
  }

  async review(id: string, input: ProviderReviewDto, adminId: string) {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new BadRequestException("Invalid review");
    if (
      !["pending", "approved", "rejected", "suspended"].includes(
        String(input.status),
      )
    ) {
      throw new BadRequestException("Invalid review status");
    }
    const controls = await this.getControls();

    const { profile, accountSnapshot, paidVerified, invoiceNotification } =
      await this.dataSource.transaction(async (manager) => {
        const account = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
          where: { id },
          lock: { mode: "pessimistic_write" },
        });
        if (!account) throw new NotFoundException("User not found");
        if (!account.providerProfile)
          throw new BadRequestException("No provider application");

        const prior = account.providerProfile;
        const destination: ProviderDestination =
          input.destination ??
          prior.destination ??
          (prior.kind === "notary" ? "legal" : "services");
        if (!["services", "marketing", "legal"].includes(destination)) {
          throw new BadRequestException("Invalid provider destination");
        }

        const services =
          input.services !== undefined
            ? normalizeServiceGrants(input.services)
            : prior.services;
        const categories = Array.isArray(input.categories)
          ? [...new Set(input.categories)]
          : input.services !== undefined
            ? [...new Set((services || []).map((s) => s.category))]
            : prior.categories;

        if (
          destination === "services" &&
          categories.some((c) => isLegalCategory(c) || isMarketingCategory(c))
        ) {
          throw new BadRequestException(
            "General service grants cannot include legal or marketing categories",
          );
        }

        const profile: ProviderProfile = {
          ...prior,
          applicationId: prior.applicationId || randomUUID(),
          destination,
          status: input.status,
          categories,
          ...(services !== undefined ? { services } : {}),
          reviewNote: text(input.reviewNote, 2000),
          reviewedBy: adminId,
          reviewedAt: new Date().toISOString(),
          identityVerified: Boolean(account.nafathVerifiedAt),
        };

        let invoiceNotification:
          | { email?: string | null; amount: number }
          | undefined;

        if (profile.status === "approved") {
          const keepLegacyFixed =
            input.agreementType === "fixed" ||
            (input.agreementType === undefined &&
              prior.agreementType === "fixed" &&
              input.agreementValue === undefined);

          if (keepLegacyFixed) {
            profile.agreementType = "fixed";
            profile.agreementValue =
              typeof input.agreementValue === "number"
                ? input.agreementValue
                : prior.agreementValue;
          } else {
            profile.agreementType = "percentage";
            if (typeof input.agreementValue === "number") {
              profile.agreementValue = input.agreementValue;
            } else {
              // Omitted or null agreementValue uses the configurable global default.
              delete profile.agreementValue;
            }
          }
          profile.minOffer = input.minOffer ?? prior.minOffer ?? 0;
          profile.maxOffer = input.maxOffer ?? prior.maxOffer ?? 9999999999;

          validateProviderReview(profile);
          if (
            profile.kind === "notary" &&
            (!profile.licenseNumber || !profile.licenseDocument)
          ) {
            throw new BadRequestException("Notary license evidence is required");
          }
        } else if (profile.status === "pending") {
          // Reopen rejected/suspended application for editing.
          delete profile.archivedAt;
          profile.applicationId = randomUUID();
          delete profile.activationFee;
          delete profile.activationInvoiceId;
          delete profile.activationPaidAt;
          await this.cancelUnpaidActivationInvoicesTx(manager, id);
        } else {
          if (!profile.reviewNote) {
            throw new BadRequestException(
              "Enter a reason for rejection or suspension",
            );
          }
          await this.cancelUnpaidActivationInvoicesTx(manager, id);
        }

        if (
          input.activationFee !== undefined &&
          ["approved", "pending"].includes(profile.status) &&
          !(profile.status === "pending" && prior.status !== "pending")
        ) {
          if (!validMoney(input.activationFee)) {
            throw new BadRequestException("Invalid activation fee");
          }
          if (input.activationFee === 0) {
            if (profile.activationPaidAt) {
              throw new ConflictException(
                "Activation fee has already been paid",
              );
            }
            await this.cancelUnpaidActivationInvoicesTx(manager, id);
            delete profile.activationFee;
            delete profile.activationInvoiceId;
            delete profile.activationPaidAt;
          } else {
            const issued = await this.upsertActivationInvoiceTx(
              manager,
              account,
              profile,
              input.activationFee,
              undefined,
            );
            if (issued.created) {
              invoiceNotification = {
                email: account.email,
                amount: issued.total,
              };
            }
          }
        }

        await manager.update(User, id, { providerProfile: profile });
        // The notification is committed with the review, so the user always has its reason.
        await manager.save(Notification, {
          userId: id,
          type: NotificationType.SYSTEM,
          title: "حالة طلب مزود الخدمة",
          message:
            profile.reviewNote ||
            (profile.status === "approved"
              ? "تم اعتماد طلبك كمزود خدمة. يمكنك متابعة متطلبات التفعيل من صفحة مزود الخدمة."
              : "تمت إعادة فتح طلب مزود الخدمة للتعديل."),
          data: { providerStatus: profile.status },
        });

        let paidVerified = true;
        if (requiresActivationPayment(profile)) {
          if (!profile.activationPaidAt || !profile.activationInvoiceId) {
            paidVerified = false;
          } else {
            const inv = await manager.findOne(Invoice, {
              where: { id: profile.activationInvoiceId },
            });
            paidVerified = this.isMatchingPaidActivationInvoice(
              id,
              profile,
              inv,
            );
          }
        }

        return {
          profile,
          accountSnapshot: {
            isActive: account.isActive,
            nafathVerifiedAt: account.nafathVerifiedAt,
          },
          paidVerified,
          invoiceNotification,
        };
      });

    if (invoiceNotification?.email && this.mailService) {
      await this.mailService.sendProviderActivationInvoiceEmail({
        to: invoiceNotification.email,
        walletUrl: `${this.resolveFrontendUrl()}/wallet?tab=invoices`,
        amount: invoiceNotification.amount,
      });
    }

    return projectProviderProfile(
      profile,
      accountSnapshot,
      controls.defaultCommissionPercent,
      paidVerified,
    )!;
  }

  async getControls() {
    const [fee, scope, commission] = await Promise.all([
      this.settings.findOne("notary_platform_fee"),
      this.settings.findOne("notary_online_all_cities"),
      this.settings.findOne("provider_default_commission_percent"),
    ]);
    const amount = fee ? Number(fee.value) : null;
    const rawCommission = commission ? Number(commission.value) : 0;
    const defaultCommissionPercent =
      commission &&
      validMoney(rawCommission) &&
      rawCommission >= 0 &&
      rawCommission <= 100
        ? rawCommission
        : 0;
    return {
      notaryPlatformFee:
        amount !== null && validMoney(amount) && amount > 0 ? amount : null,
      onlineAllCities: scope?.value === "true",
      defaultCommissionPercent,
    };
  }

  async saveControls(input: {
    notaryPlatformFee?: number;
    onlineAllCities?: boolean;
    defaultCommissionPercent?: number;
  }) {
    if (input.notaryPlatformFee !== undefined && (!validMoney(input.notaryPlatformFee) || input.notaryPlatformFee <= 0))
      throw new BadRequestException(
        "Enter a positive platform fee with at most two decimals",
      );
    if (typeof input.onlineAllCities !== "boolean")
      throw new BadRequestException("Select the online city policy");
    const entries = [
      ...(input.notaryPlatformFee !== undefined
        ? [{ key: "notary_platform_fee", value: String(input.notaryPlatformFee) }]
        : []),
      { key: "notary_online_all_cities", value: String(input.onlineAllCities) },
    ];
    if (input.defaultCommissionPercent !== undefined) {
      if (
        !validMoney(input.defaultCommissionPercent) ||
        input.defaultCommissionPercent > 100
      ) {
        throw new BadRequestException(
          "Default commission percentage must be between 0 and 100",
        );
      }
      entries.push({
        key: "provider_default_commission_percent",
        value: String(input.defaultCommissionPercent),
      });
    }
    await this.settings.batchSave(entries);
    return this.getControls();
  }

  private resolveOpportunitiesScope(
    profile: ProviderProfile,
    requestedScope?: string,
  ): ProviderDestination {
    if (requestedScope !== undefined) {
      if (!["services", "marketing", "legal"].includes(requestedScope)) {
        throw new BadRequestException("Invalid opportunities scope");
      }
      return requestedScope as ProviderDestination;
    }
    if (profile.destination) return profile.destination;
    if (profile.kind === "notary") return "legal";
    return "services";
  }

  private assertCanBrowseScope(
    profile: ProviderProfile,
    scope: ProviderDestination,
  ) {
    if (scope === "marketing") {
      const allowed =
        profile.destination === "marketing" ||
        (!profile.destination &&
          profile.categories.some((c) => isMarketingCategory(c)));
      if (!allowed) {
        throw new ForbiddenException(
          "Marketing provider authorization is required",
        );
      }
      return;
    }
    if (scope === "legal") {
      const allowed =
        profile.destination === "legal" ||
        (!profile.destination && (profile.kind === "notary" ||
          profile.categories.some((c) => isLegalCategory(c))));
      if (!allowed) {
        throw new ForbiddenException(
          "Legal provider authorization is required",
        );
      }
      return;
    }
    if (profile.destination === "marketing" || profile.destination === "legal" ||
        (!profile.destination && (profile.kind === "notary" ||
          !profile.categories.some(c => !isLegalCategory(c) && !isMarketingCategory(c))))) {
      throw new ForbiddenException(
        "Department providers must use their department opportunities scope",
      );
    }
  }

  async opportunities(
    id: string,
    page: number,
    filter: { category?: string; service?: string; scope?: string } = {},
  ) {
    const account = await this.account(id);
    const profile = await this.assertProviderReady(account);
    const scope = this.resolveOpportunitiesScope(profile, filter.scope);
    this.assertCanBrowseScope(profile, scope);
    const controls = await this.getControls();

    const query = this.requests
      .createQueryBuilder("request")
      .where("request.status = :status", { status: ServiceStatus.PENDING })
      .andWhere("request.assignedAgentId IS NULL")
      .andWhere("request.userId != :id", { id });

    if (scope === "services") {
      query.andWhere(GENERAL_EXCLUDE_MARKETING_LEGAL_SQL);
    } else if (scope === "marketing") {
      query.andWhere(MARKETING_SCOPE_SQL);
    } else if (scope === "legal") {
      query.andWhere(LEGAL_SCOPE_SQL);
      if (profile.kind === "notary") {
        query.andWhere(
          `(${providerCategoryExpression}) = 'legal_documentation'`,
        );
      }
    }

    if (filter.category) {
      query.andWhere(
        filter.category === "legal"
          ? "request.category = :browseCategory"
          : `(${providerCategoryExpression}) = :browseCategory`,
        { browseCategory: filter.category },
      );
    }
    if (filter.service) {
      query.andWhere("request.serviceType = :browseService", {
        browseService: filter.service,
      });
    }

    const [items, total] = await query
      .orderBy("request.createdAt", "DESC")
      .skip((page - 1) * 30)
      .take(30)
      .getManyAndCount();

    const safeItems = items.filter((item) => {
      if (scope === "services" && isDepartmentOnlyRequest(item)) return false;
      if (scope === "marketing" && !isMarketingRequest(item)) return false;
      if (scope === "legal") {
        if (!isLegalRequest(item)) return false;
        if (
          profile.kind === "notary" &&
          providerRequestCategory(item) !== "legal_documentation"
        ) {
          return false;
        }
      }
      return true;
    });

    const licenseExpired = providerLicenseExpired(profile);

    return {
      items: safeItems.map((item) => {
        const serviceCategory = providerRequestCategory(item);
        const availableDeliveryModes = providerDeliveryModes(
          profile,
          item,
          controls.onlineAllCities,
        );
        const ownOffer =
          providerMetadata(item.metadata).providerOffers?.[id] || null;
        const canOffer =
          !ownOffer &&
          !licenseExpired &&
          availableDeliveryModes.length > 0 &&
          hasServiceGrant(profile, { ...item, category: serviceCategory });

        return {
          id: item.id,
          category: item.category,
          serviceCategory,
          serviceType: item.serviceType,
          city: item.city,
          district: item.district,
          quantity: item.quantity,
          description: item.description || null,
          requestedDeliveryMode:
            metadataRecord(item.metadata).requestedDeliveryMode || "any",
          availableDeliveryModes,
          createdAt: item.createdAt,
          ownOffer,
          canOffer,
        };
      }),
      total,
      page,
    };
  }

  async offer(
    requestId: string,
    userId: string,
    input: { amount: number; deliveryMode: DeliveryMode; note?: string },
  ) {
    const rawNote = typeof input?.note === "string" ? input.note.trim() : "";
    const note = rawNote;
    if (note.length < 10 || note.length > 2000) {
      throw new BadRequestException(
        "Offer description must be between 10 and 2000 characters",
      );
    }
    const controls = await this.getControls();

    return this.dataSource.transaction(async (manager) => {
      const provider = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
        where: { id: userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!provider) throw new NotFoundException("Provider not found");
      const profile = await this.assertProviderReady(provider);
      const request = await manager.findOne(ServiceRequest, {
        where: { id: requestId },
        lock: { mode: "pessimistic_write" },
      });
      if (!request) throw new NotFoundException("Request not found");
      if (
        request.userId === userId ||
        request.status !== ServiceStatus.PENDING ||
        request.assignedAgentId
      )
        throw new BadRequestException("This request is not open for offers");
      const category = providerRequestCategory(request);
      if (profile.kind === "notary" && category !== "legal_documentation")
        throw new ForbiddenException(
          "Notaries may offer documentation services only",
        );
      assertProviderCanOffer(
        profile,
        { ...request, category },
        input.amount,
        input.deliveryMode,
        controls.onlineAllCities,
      );
      if (
        Object.keys(providerMetadata(request.metadata).providerOffers || {})
          .length >= 100
      )
        throw new BadRequestException(
          "The maximum number of offers has been reached",
        );
      if (providerMetadata(request.metadata).providerOffers?.[userId])
        throw new ConflictException("An offer already exists for this request");

      let commission: number;
      let commissionPercent: number | undefined;
      if (profile.agreementType === "fixed") {
        commission = Math.round(Number(profile.agreementValue!) * 100) / 100;
      } else {
        commissionPercent = resolveEffectiveCommissionPercent(
          profile,
          controls.defaultCommissionPercent,
        )!;
        commission =
          Math.round((Math.round(input.amount * 100) * commissionPercent) / 100) / 100;
      }
      const netEarnings = Math.round((input.amount - commission) * 100) / 100;

      const offer: ProviderOffer = {
        providerId: userId,
        amount: input.amount,
        deliveryMode: input.deliveryMode,
        note,
        createdAt: new Date().toISOString(),
        commission,
        ...(commissionPercent !== undefined ? { commissionPercent } : {}),
        netEarnings,
      };
      request.metadata = {
        ...providerMetadata(request.metadata),
        providerOffers: {
          ...providerMetadata(request.metadata).providerOffers,
          [userId]: offer,
        },
      };
      await manager.save(ServiceRequest, request);
      return offer;
    });
  }

  async offers(requestId: string, user: { id: string; role: Role }) {
    const request = await this.requests.findOne({ where: { id: requestId } });
    if (!request) throw new NotFoundException("Request not found");
    if (user.role !== Role.ADMIN && request.userId !== user.id)
      throw new ForbiddenException("Access denied");
    const offers = Object.values(
      providerMetadata(request.metadata).providerOffers || {},
    );
    return {
      offers: offers.map(
        ({ commission, commissionPercent, netEarnings, note, ...offer }) =>
          user.role === Role.ADMIN
            ? { ...offer, commission, commissionPercent, netEarnings, note }
            : offer,
      ),
      selection: providerMetadata(request.metadata).providerSelection || null,
    };
  }

  async assign(requestId: string, providerId: string) {
    const controls = await this.getControls();
    return this.dataSource.transaction(async (manager) => {
      const provider = await manager.findOne(User, {
        select: PROVIDER_USER_SELECT,
        where: { id: providerId },
        lock: { mode: "pessimistic_write" },
      });
      if (!provider) throw new NotFoundException("Provider not found");
      const profile = await this.assertProviderReady(provider);
      const request = await manager.findOne(ServiceRequest, {
        where: { id: requestId },
        lock: { mode: "pessimistic_write" },
      });
      if (!request) throw new NotFoundException("Request not found");
      if (!request.userId)
        throw new BadRequestException(
          "Request owner is required before invoicing",
        );
      if (
        request.assignedAgentId ||
        providerMetadata(request.metadata).providerSelection ||
        [ServiceStatus.CANCELLED, ServiceStatus.COMPLETED].includes(
          request.status,
        )
      )
        throw new ConflictException("Request is already assigned or closed");
      const offer: ProviderOffer | undefined = providerMetadata(
        request.metadata,
      ).providerOffers?.[providerId];
      if (!offer)
        throw new BadRequestException("Provider has not submitted an offer");
      assertProviderCanOffer(
        profile,
        { ...request, category: providerRequestCategory(request) },
        offer.amount,
        offer.deliveryMode,
        controls.onlineAllCities,
      );
      const isNotary = profile.kind === "notary";
      if (isNotary && controls.notaryPlatformFee === null)
        throw new BadRequestException(
          "Configure the platform fee before accepting a notary request",
        );
      const total = isNotary ? controls.notaryPlatformFee! : offer.amount;
      const existing = await manager.find(Invoice, {
        where: { referenceId: requestId, referenceType: "ServiceRequest" },
      });
      if (existing.some((invoice) => invoice.status === InvoiceStatus.PAID))
        throw new ConflictException("This request has already been paid");
      // Cancel earlier unpaid prices before issuing the accepted provider invoice.
      for (const invoice of existing)
        if (invoice.status !== InvoiceStatus.CANCELLED) {
          invoice.status = InvoiceStatus.CANCELLED;
          await manager.save(Invoice, invoice);
        }
      const invoice = await manager.save(
        Invoice,
        manager.create(Invoice, {
          userId: request.userId,
          referenceType: "ServiceRequest",
          referenceId: requestId,
          status: InvoiceStatus.UNPAID,
          amount: total,
          total,
          tax: 0,
          serviceFee: 0,
          description: isNotary
            ? `رسوم المنصة لطلب التوثيق: ${request.serviceType}`
            : `فاتورة خدمة: ${request.serviceType}`,
        }),
      );
      request.assignedAgentId = providerId;
      request.assignedAt = new Date();
      request.adminAccepted = true;
      request.status = ServiceStatus.ASSIGNED;
      request.invoiceSent = true;
      request.invoicePrice = total;
      request.price = total;
      request.invoiceGenerated = true;
      request.clientDecision = ClientDecision.ACCEPTED;
      request.metadata = {
        ...providerMetadata(request.metadata),
        providerSelection: {
          providerId,
          deliveryMode: offer.deliveryMode,
          amount: offer.amount,
          platformFee: isNotary ? total : offer.commission,
          ...(offer.commissionPercent !== undefined
            ? { commissionPercent: offer.commissionPercent }
            : {}),
          netEarnings:
            offer.netEarnings ??
            Math.round((offer.amount - offer.commission) * 100) / 100,
          acceptedAt: new Date().toISOString(),
          invoiceId: invoice.id,
          chargedAmount: total,
        },
      };
      await manager.save(ServiceRequest, request);
      await manager.save(Notification, {
        userId: request.userId,
        type: NotificationType.SERVICE_REQUEST,
        title: "تم قبول عرض مزود الخدمة",
        message: "يمكنك سداد الفاتورة من محفظتك لإتاحة رقم التواصل مع المزود.",
        data: { requestId, invoiceId: invoice.id },
      });
      return { requestId, invoiceId: invoice.id, total };
    });
  }

  async departmentMembers(
    destination: string,
    page: number,
    actor: {
      id: string;
      role: Role;
      departments?: unknown[];
      departmentPermissions?: Record<string, unknown>;
    },
  ) {
    if (destination !== "marketing" && destination !== "legal") {
      throw new BadRequestException("Invalid department destination");
    }
    if (!departmentAccess(actor as User, destination)) {
      throw new ForbiddenException("Access denied");
    }

    const qb = this.users
      .createQueryBuilder("user")
      .addSelect("user.providerProfile")
      .where("user.providerProfile IS NOT NULL")
      .andWhere("user.isActive = true")
      .andWhere(`user.providerProfile ->> 'status' = 'approved'`)
      .andWhere(`user.providerProfile ->> 'archivedAt' IS NULL`)
      .andWhere(
        `(COALESCE((user.providerProfile ->> 'onboardingVersion')::int, 1) < 2 OR (user.nafathVerifiedAt IS NOT NULL AND (COALESCE((user.providerProfile ->> 'activationFee')::numeric, 0) <= 0 OR (user.providerProfile ->> 'activationPaidAt') IS NOT NULL)))`,
      );

    if (destination === "marketing") {
      qb.andWhere(
        `(user.providerProfile ->> 'destination' = 'marketing' OR ((user.providerProfile ->> 'destination') IS NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(user.providerProfile -> 'categories', '[]'::jsonb)) cat WHERE LOWER(cat) = 'marketing' OR starts_with(LOWER(cat), 'marketing_'))))`,
      );
    } else {
      qb.andWhere(
        `(user.providerProfile ->> 'destination' = 'legal' OR user.providerProfile ->> 'kind' = 'notary' OR ((user.providerProfile ->> 'destination') IS NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(user.providerProfile -> 'categories', '[]'::jsonb)) cat WHERE LOWER(cat) = 'legal' OR starts_with(LOWER(cat), 'legal_'))))`,
      );
    }

    const [rows, total] = await qb
      .orderBy("user.createAt", "DESC")
      .skip((page - 1) * 30)
      .take(30)
      .getManyAndCount();

    const [controls, paidMap] = await Promise.all([
      this.getControls(),
      this.verifyActivationInvoicesBatch(rows),
    ]);

    const items = rows
      .filter((user) => {
        const profile = user.providerProfile;
        if (!profile) return false;
        const paidVerified = paidMap.get(user.id) ?? false;
        if (computeActivationState(profile, user, paidVerified) !== "active") {
          return false;
        }
        if (destination === "marketing") {
          return (
            profile.destination === "marketing" ||
            (!profile.destination &&
              (profile.categories || []).some((c) => isMarketingCategory(c)))
          );
        }
        return (
          profile.destination === "legal" ||
          profile.kind === "notary" ||
          (!profile.destination &&
            (profile.categories || []).some((c) => isLegalCategory(c)))
        );
      })
      .map((user) => ({
        id: user.id,
        firstName: user.firstName || null,
        lastName: user.lastName || null,
        providerProfile: sanitizeDepartmentMemberProfile(
          user.providerProfile!,
          user,
          controls.defaultCommissionPercent,
          paidMap.get(user.id) ?? false,
        ),
      }));

    return { items, total, page };
  }

  async myRequests(id: string, page: number) {
    const [items, total] = await this.requests.findAndCount({
      where: { userId: id },
      order: { createdAt: "DESC" },
      take: 30,
      skip: (page - 1) * 30,
    });
    return {
      items: items.map((request) => ({
        id: request.id,
        category: request.category,
        serviceType: request.serviceType,
        city: request.city,
        quantity: request.quantity,
        metadata: {
          providerSelection:
            providerMetadata(request.metadata).providerSelection || null,
        },
      })),
      total,
      page,
    };
  }

  async contact(requestId: string, userId: string) {
    const request = await this.requests.findOne({ where: { id: requestId } });
    if (!request) throw new NotFoundException("Request not found");
    if (request.userId !== userId)
      throw new ForbiddenException("Access denied");
    const invoice = await this.invoices.findOne({
      where: {
        id:
          providerMetadata(request.metadata).providerSelection?.invoiceId ||
          "00000000-0000-0000-0000-000000000000",
      },
    });
    if (!contactIsUnlocked(request, invoice, userId))
      return { unlocked: false, phone: null };
    const provider = await this.account(request.assignedAgentId);
    if (
      provider.providerProfile?.status !== "approved" ||
      provider.isActive === false
    )
      return { unlocked: false, phone: null };
    return {
      unlocked: true,
      phone: provider.phone || null,
      name: [provider.firstName, provider.lastName].filter(Boolean).join(" "),
    };
  }
}
