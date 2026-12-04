import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Interval } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { isEmail } from "class-validator";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { DataSource, EntityManager, IsNull, Repository } from "typeorm";
import { MailService } from "../mail/mail.service";
import {
  ProviderInvitation,
  type ProviderInvitationDeliveryStatus,
} from "./entities/provider-invitation.entity";
import { isLegalCategory, isMarketingCategory } from "./provider-category";
import { normalizeServiceGrants, validCategorySlug } from "./provider-policy";
import type { ProviderDestination, ServiceGrant } from "./provider-profile";

const INVITATION_TTL_MS = 7 * 86_400_000;
const MAX_DELIVERY_ATTEMPTS = 5;
const LEASE_MS = 5 * 60_000;

interface SignedTokenPayload {
  purpose: "provider-registration";
  id: string;
  nonce: string;
  exp: number;
}

export interface SanitizedProviderInvitation {
  id: string;
  email: string;
  destination: ProviderDestination;
  requestedCategories: string[];
  requestedServices: ServiceGrant[];
  invitedBy: string;
  deliveryStatus: ProviderInvitationDeliveryStatus;
  attemptCount: number;
  lastError: string | null;
  nextAttemptAt: Date | null;
  sentAt: Date | null;
  expiresAt: Date;
  acceptedAt: Date | null;
  acceptedByUserId: string | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function invitationRetryPolicy(
  error: unknown,
  attempt: number,
  now = Date.now(),
): { retry: boolean; delayMs: number } {
  const candidate =
    error && typeof error === "object"
      ? (error as {
          status?: number;
          statusCode?: number;
          code?: string;
          headers?: Record<string, unknown>;
        })
      : {};
  const status = Number(candidate.status ?? candidate.statusCode);
  const temporary =
    status === 429 ||
    status >= 500 ||
    [
      "ETIMEDOUT",
      "ECONNRESET",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "ECONNABORTED",
      "ESOCKET",
      "ECONNECTION",
    ].includes(candidate.code || "");
  const header = candidate.headers?.["retry-after"];
  const seconds =
    typeof header === "string" || typeof header === "number"
      ? Number(header)
      : NaN;
  const date = typeof header === "string" ? Date.parse(header) : NaN;
  const retryAfterMs = Number.isFinite(seconds)
    ? seconds * 1000
    : Number.isFinite(date)
      ? Math.max(0, date - now)
      : 0;
  const backoff =
    Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1)) +
    Math.floor(Math.random() * 1_000);
  return {
    retry: temporary && attempt < MAX_DELIVERY_ATTEMPTS,
    delayMs: Math.max(backoff, retryAfterMs),
  };
}

@Injectable()
export class ProviderInvitationsService {
  private readonly logger = new Logger(ProviderInvitationsService.name);
  private isProcessing = false;

  constructor(
    @InjectRepository(ProviderInvitation)
    private readonly invitations: Repository<ProviderInvitation>,
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    @Optional() private readonly mailService?: MailService,
  ) {}

  private secret(): string {
    const secret = this.config.get<string>("auth.secret");
    if (!secret) {
      throw new ServiceUnavailableException(
        "Provider invitations are unavailable",
      );
    }
    return secret;
  }

  private sign(payload: string, secret: string): Buffer {
    return createHmac("sha256", secret)
      .update(`provider-invitation:${payload}`)
      .digest();
  }

  private hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  private encryptToken(token: string, secret: string): string {
    const key = createHash("sha256").update(secret).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(token, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
  }

  private decryptToken(ciphertext: string, secret: string): string {
    const [ivPart, tagPart, dataPart] = ciphertext.split(".");
    if (!ivPart || !tagPart || !dataPart) {
      throw new Error("Corrupt invitation token envelope");
    }
    const key = createHash("sha256").update(secret).digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(ivPart, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(dataPart, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }

  private buildToken(id: string, expiresAt: Date): {
    token: string;
    tokenHash: string;
    tokenCiphertext: string;
  } {
    const secret = this.secret();
    const payload: SignedTokenPayload = {
      purpose: "provider-registration",
      id,
      nonce: randomBytes(16).toString("base64url"),
      exp: expiresAt.getTime(),
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = this.sign(encoded, secret).toString("base64url");
    const token = `${encoded}.${sig}`;
    return {
      token,
      tokenHash: this.hashToken(token),
      tokenCiphertext: this.encryptToken(token, secret),
    };
  }

  private verifyTokenSignature(token: unknown): {
    id: string;
    tokenHash: string;
  } {
    if (typeof token !== "string" || token.length > 2048) {
      throw new ForbiddenException("A valid provider invitation is required");
    }
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra || !/^[\w-]+$/.test(signature)) {
      throw new ForbiddenException("Invalid provider invitation");
    }
    const secret = this.secret();
    const expected = this.sign(payload, secret);
    const actual = Buffer.from(signature, "base64url");
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      throw new ForbiddenException("Invalid provider invitation");
    }
    let parsed: SignedTokenPayload;
    try {
      parsed = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      ) as SignedTokenPayload;
    } catch {
      throw new ForbiddenException("Invalid provider invitation");
    }
    if (
      parsed.purpose !== "provider-registration" ||
      !parsed.id ||
      !parsed.nonce ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= Date.now()
    ) {
      throw new ForbiddenException("Provider invitation expired or invalid");
    }
    return { id: parsed.id, tokenHash: this.hashToken(token) };
  }

  private resolveFrontendUrl(): string {
    const explicit =
      this.config.get<string>("FRONTEND_URL") ||
      this.config.get<string>("PUBLIC_BASE_URL") ||
      this.config
        .get<string>("CORS_ORIGIN")
        ?.split(",")
        .map((s) => s.trim())
        .find(Boolean);
    return (explicit || "http://localhost:3000").replace(/\/+$/, "");
  }

  private sanitize(row: ProviderInvitation): SanitizedProviderInvitation {
    return {
      id: row.id,
      email: row.email,
      destination: row.destination,
      requestedCategories: Array.isArray(row.requestedCategories)
        ? row.requestedCategories
        : [],
      requestedServices: Array.isArray(row.requestedServices)
        ? row.requestedServices
        : [],
      invitedBy: row.invitedBy,
      deliveryStatus: row.deliveryStatus,
      attemptCount: row.attemptCount,
      lastError: row.lastError ?? null,
      nextAttemptAt: row.nextAttemptAt ?? null,
      sentAt: row.sentAt ?? null,
      expiresAt: row.expiresAt,
      acceptedAt: row.acceptedAt ?? null,
      acceptedByUserId: row.acceptedByUserId ?? null,
      revokedAt: row.revokedAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private normalizeInvitationInput(input: {
    email: string;
    destination: ProviderDestination;
    requestedCategories?: string[];
    requestedServices?: ServiceGrant[];
  }) {
    const email =
      typeof input?.email === "string" ? input.email.trim().toLowerCase() : "";
    if (!email || email.length > 320 || !isEmail(email)) {
      throw new BadRequestException("Enter a valid recipient email address");
    }
    const destination = input.destination;
    if (!["services", "marketing", "legal"].includes(destination)) {
      throw new BadRequestException("Invalid provider destination");
    }
    const requestedServices = input.requestedServices?.length
      ? normalizeServiceGrants(input.requestedServices)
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
        ...requestedServices.map((s) => s.category),
      ]),
    ];
    if (
      destination === "services" &&
      requestedCategories.some((c) => isLegalCategory(c) || isMarketingCategory(c))
    ) {
      throw new BadRequestException(
        "General service invitations cannot include legal or marketing categories",
      );
    }
    return { email, destination, requestedCategories, requestedServices };
  }

  async createInvitation(
    adminId: string,
    input: {
      email: string;
      destination: ProviderDestination;
      requestedCategories?: string[];
      requestedServices?: ServiceGrant[];
    },
  ): Promise<SanitizedProviderInvitation & { token?: string }> {
    const normalized = this.normalizeInvitationInput(input);
    const now = new Date();
    let plainTokenForNonProd: string | undefined;

    const saved = await this.dataSource.transaction(async (manager) => {
      // Lock the normalized address even when no invitation row exists yet.
      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `provider-invitation:${normalized.email}`,
      ]);
      const repo = manager.getRepository(ProviderInvitation);
      const existing = await repo.findOne({
        where: {
          email: normalized.email,
          acceptedAt: IsNull(),
          revokedAt: IsNull(),
        },
        lock: { mode: "pessimistic_write" },
      });

      if (existing) {
        const notExpired = new Date(existing.expiresAt).getTime() > now.getTime();
        const sameScope = existing.destination === normalized.destination &&
          JSON.stringify([...existing.requestedCategories].sort()) === JSON.stringify([...normalized.requestedCategories].sort()) &&
          JSON.stringify(existing.requestedServices.map(g => `${g.category}::${g.service}`).sort()) ===
            JSON.stringify(normalized.requestedServices.map(g => `${g.category}::${g.service}`).sort());
        if (notExpired && !sameScope && existing.deliveryStatus === "sending") {
          throw new ConflictException("Invitation delivery is in progress; retry after it completes");
        }
        if (
          notExpired && sameScope &&
          (existing.deliveryStatus === "queued" ||
            existing.deliveryStatus === "sending" ||
            (existing.deliveryStatus === "sent" &&
              existing.destination === normalized.destination))
        ) {
          return existing;
        }
        existing.revokedAt = now;
        await repo.save(existing);
      }

      const id = randomUUID();
      const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
      const { token, tokenHash, tokenCiphertext } = this.buildToken(
        id,
        expiresAt,
      );
      plainTokenForNonProd = token;

      const entity = repo.create({
        id,
        email: normalized.email,
        destination: normalized.destination,
        requestedCategories: normalized.requestedCategories,
        requestedServices: normalized.requestedServices,
        tokenHash,
        tokenCiphertext,
        invitedBy: adminId,
        deliveryStatus: "queued",
        attemptCount: 0,
        lastError: null,
        nextAttemptAt: now,
        leaseUntil: null,
        sentAt: null,
        expiresAt,
        acceptedAt: null,
        acceptedByUserId: null,
        revokedAt: null,
      });
      return repo.save(entity);
    });

    if (
      process.env.NODE_ENV !== "test" &&
      process.env.EMAIL_QUEUE_ENABLED !== "false"
    ) {
      setImmediate(() => void this.processPendingDeliveries());
    }

    return {
      ...this.sanitize(saved),
      ...(plainTokenForNonProd && process.env.NODE_ENV !== "production"
        ? { token: plainTokenForNonProd }
        : {}),
    };
  }

  async list(page = 1) {
    const safePage = Math.max(1, Math.min(10000, Math.floor(Number(page) || 1)));
    const [items, total] = await this.invitations.findAndCount({
      order: { createdAt: "DESC" },
      take: 30,
      skip: (safePage - 1) * 30,
    });
    return {
      items: items.map((item) => this.sanitize(item)),
      total,
      page: safePage,
    };
  }

  async resend(
    id: string,
    adminId?: string,
  ): Promise<SanitizedProviderInvitation> {
    const now = new Date();
    const saved = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ProviderInvitation);
      const invitation = await repo.findOne({
        where: { id },
        lock: { mode: "pessimistic_write" },
      });
      if (!invitation) {
        throw new NotFoundException("Invitation not found");
      }
      if (invitation.acceptedAt) {
        throw new ConflictException("Invitation has already been accepted");
      }
      if (invitation.revokedAt) {
        throw new ConflictException("Invitation is no longer active");
      }
      if (
        invitation.deliveryStatus === "sending" &&
        invitation.leaseUntil &&
        new Date(invitation.leaseUntil).getTime() > now.getTime()
      ) {
        throw new ConflictException("Invitation delivery is already in progress");
      }

      const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
      const { tokenHash, tokenCiphertext } = this.buildToken(
        invitation.id,
        expiresAt,
      );
      invitation.tokenHash = tokenHash;
      invitation.tokenCiphertext = tokenCiphertext;
      invitation.expiresAt = expiresAt;
      invitation.deliveryStatus = "queued";
      invitation.attemptCount = 0;
      invitation.nextAttemptAt = now;
      invitation.leaseUntil = null;
      invitation.lastError = null;
      if (adminId) invitation.invitedBy = adminId;

      return repo.save(invitation);
    });

    if (
      process.env.NODE_ENV !== "test" &&
      process.env.EMAIL_QUEUE_ENABLED !== "false"
    ) {
      setImmediate(() => void this.processPendingDeliveries());
    }

    return this.sanitize(saved);
  }

  async validatePublic(token: unknown): Promise<{
    valid: true;
    expiresAt: Date;
    destination: ProviderDestination;
    requestedCategories: string[];
    requestedServices: ServiceGrant[];
  }> {
    const { id, tokenHash } = this.verifyTokenSignature(token);
    const invitation = await this.invitations.findOne({
      where: { id, tokenHash },
    });
    if (
      !invitation ||
      invitation.revokedAt ||
      invitation.acceptedAt ||
      new Date(invitation.expiresAt).getTime() <= Date.now()
    ) {
      throw new ForbiddenException("Provider invitation expired or invalid");
    }
    return {
      valid: true,
      expiresAt: invitation.expiresAt,
      destination: invitation.destination,
      requestedCategories: Array.isArray(invitation.requestedCategories)
        ? invitation.requestedCategories
        : [],
      requestedServices: Array.isArray(invitation.requestedServices)
        ? invitation.requestedServices
        : [],
    };
  }

  async claimForApplication(
    manager: EntityManager,
    token: unknown,
    applicantUserId: string,
    applicantEmail?: string | null,
  ): Promise<SanitizedProviderInvitation> {
    const { id, tokenHash } = this.verifyTokenSignature(token);
    const repo = manager.getRepository(ProviderInvitation);
    const invitation = await repo.findOne({
      where: { id, tokenHash },
      lock: { mode: "pessimistic_write" },
    });
    if (
      !invitation ||
      invitation.revokedAt ||
      new Date(invitation.expiresAt).getTime() <= Date.now()
    ) {
      throw new ForbiddenException("Provider invitation expired or invalid");
    }
    if (invitation.acceptedAt) {
      throw new ForbiddenException(
        "This provider invitation has already been used",
      );
    }
    const normalizedApplicant = (applicantEmail || "").trim().toLowerCase();
    if (
      !normalizedApplicant ||
      normalizedApplicant !== invitation.email.trim().toLowerCase()
    ) {
      throw new ForbiddenException(
        "This invitation was issued for a different email address",
      );
    }
    invitation.acceptedAt = new Date();
    invitation.acceptedByUserId = applicantUserId;
    invitation.tokenCiphertext = null;
    const saved = await repo.save(invitation);
    return this.sanitize(saved);
  }

  @Interval(10_000)
  async handleDeliveryInterval() {
    if (
      this.isProcessing ||
      process.env.EMAIL_QUEUE_ENABLED === "false" ||
      process.env.NODE_ENV === "test"
    ) {
      return;
    }
    await this.processPendingDeliveries();
  }

  async processPendingDeliveries(): Promise<void> {
    if (this.isProcessing || !this.mailService) return;
    this.isProcessing = true;
    try {
      const now = new Date();
      const claimed = await this.dataSource.transaction(async (manager) => {
        const repo = manager.getRepository(ProviderInvitation);
        // Recover stale sending leases whose process terminated before completion.
        await repo
          .createQueryBuilder()
          .update(ProviderInvitation)
          .set({ deliveryStatus: "queued", leaseUntil: null })
          .where('"deliveryStatus" = :sending', { sending: "sending" })
          .andWhere('"leaseUntil" IS NOT NULL AND "leaseUntil" <= :now', {
            now,
          })
          .execute();

        const item = await repo
          .createQueryBuilder("inv")
          .addSelect("inv.tokenCiphertext")
          .where('inv."acceptedAt" IS NULL')
          .andWhere('inv."revokedAt" IS NULL')
          .andWhere('inv."deliveryStatus" = :queued', { queued: "queued" })
          .andWhere(
            '(inv."nextAttemptAt" IS NULL OR inv."nextAttemptAt" <= :now)',
            { now },
          )
          .orderBy('inv."createdAt"', "ASC")
          .setLock("pessimistic_write", undefined, ["inv"])
          .limit(1)
          .getOne();

        if (!item) return null;

        if (new Date(item.expiresAt).getTime() <= now.getTime()) {
          item.deliveryStatus = "failed";
          item.revokedAt = now;
          item.leaseUntil = null;
          item.tokenCiphertext = null;
          item.lastError = "Invitation expired before delivery";
          await repo.save(item);
          return null;
        }

        item.deliveryStatus = "sending";
        item.attemptCount = (item.attemptCount || 0) + 1;
        item.leaseUntil = new Date(now.getTime() + LEASE_MS);
        return repo.save(item);
      });

      if (!claimed) return;

      try {
        if (!claimed.tokenCiphertext) {
          throw new Error("Missing invitation token payload");
        }
        const rawToken = this.decryptToken(
          claimed.tokenCiphertext,
          this.secret(),
        );
        const inviteUrl = `${this.resolveFrontendUrl()}/service-providers?invite=${encodeURIComponent(rawToken)}`;

        await this.mailService.sendProviderInvitationEmail({
          to: claimed.email,
          inviteUrl,
          destination: claimed.destination,
          expiresAt: new Date(claimed.expiresAt),
        });

        await this.dataSource.transaction(async (manager) => {
          const repo = manager.getRepository(ProviderInvitation);
          const row = await repo.findOne({
            where: { id: claimed.id },
            lock: { mode: "pessimistic_write" },
          });
          if (!row || row.deliveryStatus !== "sending" || row.attemptCount !== claimed.attemptCount ||
              row.acceptedAt || row.revokedAt ||
              new Date(row.leaseUntil || 0).getTime() !== new Date(claimed.leaseUntil || 0).getTime()) return;
          row.deliveryStatus = "sent";
          row.sentAt = new Date();
          row.leaseUntil = null;
          row.lastError = null;
          row.tokenCiphertext = null;
          await repo.save(row);
        });
      } catch (error: unknown) {
        const retry = invitationRetryPolicy(error, claimed.attemptCount);
        await this.dataSource.transaction(async (manager) => {
          const repo = manager.getRepository(ProviderInvitation);
          const row = await repo.findOne({
            where: { id: claimed.id },
            lock: { mode: "pessimistic_write" },
          });
          if (!row || row.deliveryStatus !== "sending" || row.attemptCount !== claimed.attemptCount ||
              row.acceptedAt || row.revokedAt ||
              new Date(row.leaseUntil || 0).getTime() !== new Date(claimed.leaseUntil || 0).getTime()) return;
          row.deliveryStatus = retry.retry ? "queued" : "failed";
          row.leaseUntil = null;
          row.nextAttemptAt = retry.retry
            ? new Date(Date.now() + retry.delayMs)
            : row.nextAttemptAt;
          row.lastError = retry.retry
            ? "Temporary mail error; retry scheduled"
            : "Email delivery failed; retry from admin panel";
          if (!retry.retry) row.tokenCiphertext = null;
          await repo.save(row);
        });
        this.logger.warn(
          `Provider invitation ${claimed.id} ${retry.retry ? "scheduled for retry" : "delivery failed"}`,
        );
      }
    } finally {
      this.isProcessing = false;
    }
  }
}
