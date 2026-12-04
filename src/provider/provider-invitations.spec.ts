import { BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { ProviderInvitationsService } from './provider-invitations.service';
import { ProviderInvitation } from './entities/provider-invitation.entity';
import { ProviderService } from './provider.service';
import { Role } from '../user/user-entity';

describe('ProviderInvitationsService durable lifecycle', () => {
  const secret = 'test-invitation-secret-key';

  function makeHarness() {
    const rows: ProviderInvitation[] = [];
    const mailService = {
      sendProviderInvitationEmail: jest.fn(async () => undefined),
    };
    const makeRepo = () => ({
      findOne: jest.fn(async (opts: any) => {
        const where = opts?.where;
        if (!where) return null;
        return (
          rows.find((row) =>
            Object.entries(where).every(([k, v]: [string, any]) => {
              if (v === null || v?._type === 'isNull') {
                return (row as any)[k] === null || (row as any)[k] === undefined;
              }
              return (row as any)[k] === v;
            }),
          ) || null
        );
      }),
      findAndCount: jest.fn(async (opts: any) => {
        const sorted = [...rows].sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        );
        const skip = opts?.skip || 0;
        const take = opts?.take || 30;
        return [sorted.slice(skip, skip + take), sorted.length] as const;
      }),
      create: jest.fn((data: Partial<ProviderInvitation>) => ({
        id: data.id || `inv-${rows.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        attemptCount: 0,
        requestedCategories: [],
        requestedServices: [],
        ...data,
      })),
      save: jest.fn(async (entity: ProviderInvitation) => {
        const idx = rows.findIndex((r) => r.id === entity.id);
        const saved = { ...entity, updatedAt: new Date() } as ProviderInvitation;
        if (idx >= 0) rows[idx] = saved;
        else rows.push(saved);
        return saved;
      }),
      createQueryBuilder: jest.fn(() => {
        let mode = 'select';
        const qb: any = {
          addSelect: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          setLock: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnThis(),
          getOne: jest.fn(async () => {
            const now = Date.now();
            return (
              rows.find(
                (r) =>
                  !r.acceptedAt &&
                  !r.revokedAt &&
                  r.deliveryStatus === 'queued' &&
                  (!r.nextAttemptAt || new Date(r.nextAttemptAt).getTime() <= now),
              ) || null
            );
          }),
          update: jest.fn(() => {
            mode = 'update';
            return qb;
          }),
          set: jest.fn().mockReturnThis(),
          execute: jest.fn(async () => ({ affected: 0 })),
        };
        return qb;
      }),
    });

    const repo = makeRepo();
    const manager = {
      query: jest.fn(async () => []),
      getRepository: jest.fn(() => repo),
      findOne: repo.findOne,
      save: repo.save,
    };
    const dataSource = {
      transaction: jest.fn(async (fn: any) => fn(manager)),
    };
    const config = new ConfigService({
      'auth.secret': secret,
      FRONTEND_URL: 'https://brokerage.example.test',
    });

    const service = new ProviderInvitationsService(
      repo as never,
      dataSource as never,
      config,
      mailService as never,
    );

    return { service, rows, repo, mailService, manager, dataSource };
  }

  it('creates an email-bound queued invitation, deduplicates active deliveries, and does not expose email on public validate', async () => {
    const { service, rows } = makeHarness();

    const first = await service.createInvitation('admin-1', {
      email: '  Provider@Example.COM ',
      destination: 'services',
      requestedCategories: ['postPurchase'],
      requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
    });

    expect(first).toMatchObject({
      email: 'provider@example.com',
      destination: 'services',
      deliveryStatus: 'queued',
    });
    expect(first.token).toBeDefined();
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(
      createHash('sha256').update(first.token!).digest('hex'),
    );

    // Duplicate create for the same email while active should deduplicate, not create a 2nd row.
    const dup = await service.createInvitation('admin-1', {
      email: 'provider@example.com',
      destination: 'services',
      requestedCategories: ['postPurchase'],
      requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
    });
    expect(rows).toHaveLength(1);
    expect(dup.id).toBe(first.id);

    // Public validation must not consume the invitation or expose email.
    const validated = await service.validatePublic(first.token!);
    expect(validated).toEqual({
      valid: true,
      expiresAt: first.expiresAt,
      destination: 'services',
      requestedCategories: ['postPurchase'],
      requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
    });
    expect((validated as any).email).toBeUndefined();
    expect(rows[0].acceptedAt).toBeFalsy();

    // Admin list never leaks tokenHash or tokenCiphertext.
    const listed = await service.list(1);
    expect(listed.total).toBe(1);
    expect((listed.items[0] as any).tokenHash).toBeUndefined();
    expect((listed.items[0] as any).tokenCiphertext).toBeUndefined();
  });

  it('processes queued invitation mail, retries transient failures, marks permanent/exhausted failures, and supports resend', async () => {
    const { service, rows, mailService } = makeHarness();

    const created = await service.createInvitation('admin-1', {
      email: 'lawyer@example.com',
      destination: 'legal',
    });

    // Simulate transient error (503) -> stays queued with backoff and attemptCount = 1.
    mailService.sendProviderInvitationEmail.mockRejectedValueOnce(
      Object.assign(new Error('Upstream timeout'), { statusCode: 503 }),
    );
    await service.processPendingDeliveries();
    expect(rows[0].deliveryStatus).toBe('queued');
    expect(rows[0].attemptCount).toBe(1);
    expect(new Date(rows[0].nextAttemptAt!).getTime()).toBeGreaterThan(Date.now() - 1000);

    // Allow immediate retry by resetting nextAttemptAt and succeed.
    rows[0].nextAttemptAt = new Date(Date.now() - 1000);
    await service.processPendingDeliveries();
    expect(rows[0].deliveryStatus).toBe('sent');
    expect(rows[0].sentAt).toBeInstanceOf(Date);
    expect(mailService.sendProviderInvitationEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: 'lawyer@example.com',
        destination: 'legal',
        inviteUrl: expect.stringContaining('/service-providers?invite='),
      }),
    );

    // Resend rotates token (invalidating old token) and requeues.
    const oldToken = created.token!;
    const resent = await service.resend(created.id, 'admin-1');
    expect(resent.deliveryStatus).toBe('queued');
    await expect(service.validatePublic(oldToken)).rejects.toThrow(ForbiddenException);

    // Exhausted permanent error marks deliveryStatus = 'failed'.
    mailService.sendProviderInvitationEmail.mockRejectedValueOnce(
      Object.assign(new Error('Invalid recipient'), { statusCode: 400 }),
    );
    await service.processPendingDeliveries();
    expect(rows[0].deliveryStatus).toBe('failed');
  });

  it('rejects expired, tampered, wrong-email, and second-use invitation redemption', async () => {
    const { service, rows, manager } = makeHarness();
    const created = await service.createInvitation('admin-1', {
      email: 'invited@example.com',
      destination: 'marketing',
    });
    const token = created.token!;

    // Tampered token rejected.
    await expect(service.validatePublic(`${token}tamper`)).rejects.toThrow(ForbiddenException);

    // Wrong email cannot claim.
    await expect(
      service.claimForApplication(manager as never, token, 'user-other', 'other@example.com'),
    ).rejects.toThrow(ForbiddenException);
    expect(rows[0].acceptedAt).toBeFalsy();

    // Correct email claims single-use atomically.
    const claimed = await service.claimForApplication(
      manager as never,
      token,
      'user-1',
      'INVITED@example.com',
    );
    expect(claimed.acceptedByUserId).toBe('user-1');
    expect(rows[0].acceptedAt).toBeInstanceOf(Date);

    // Second use rejected.
    await expect(
      service.claimForApplication(manager as never, token, 'user-1', 'invited@example.com'),
    ).rejects.toThrow(ForbiddenException);

    // Expired invitation rejected.
    const created2 = await service.createInvitation('admin-1', {
      email: 'expired@example.com',
      destination: 'services',
      requestedCategories: ['postPurchase'],
      requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
    });
    rows[1].expiresAt = new Date(Date.now() - 1000);
    await expect(service.validatePublic(created2.token!)).rejects.toThrow(ForbiddenException);
  });

  it('allows both public and invited applications without auto-approval and blocks self-mutated grants', async () => {
    const { service: invitations, rows } = makeHarness();
    const user: any = {
      id: 'applicant-1',
      email: 'applicant@example.com',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(), // Even with verified Nafath!
      providerProfile: null,
    };
    const txManager = {
      findOne: jest.fn(async (entity: any) =>
        entity?.name === 'User' || entity?.prototype?.hasOwnProperty ? user : null,
      ),
      update: jest.fn(async (_entity: any, _id: string, patch: any) => Object.assign(user, patch)),
      getRepository: jest.fn(() => ({
        findOne: jest.fn(async (opts: any) =>
          rows.find((r) => r.tokenHash === opts?.where?.tokenHash) || null,
        ),
        save: jest.fn(async (entity: any) => {
          const idx = rows.findIndex((r) => r.id === entity.id);
          if (idx >= 0) rows[idx] = entity;
          return entity;
        }),
      })),
    };
    const providerService = new ProviderService(
      { findOne: async () => user } as never,
      {} as never,
      {} as never,
      { transaction: async (fn: any) => fn(txManager) } as never,
      { findOne: async () => null } as never,
      invitations,
    );

    // Public application (no invitationToken) succeeds and stays pending (never approved!).
    const publicApp = await providerService.apply(user.id, {
      kind: 'general',
      destination: 'services',
      city: 'الرياض',
      requestedCategories: ['postPurchase'],
      requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
      deliveryModes: ['online'],
      // Attempted privilege injection must be ignored:
      status: 'approved',
      services: [{ category: 'postPurchase', service: 'الغاز' }],
      activationFee: 0,
    } as any);

    expect(publicApp).toMatchObject({
      onboardingVersion: 2,
      source: 'public',
      status: 'pending',
      destination: 'services',
      services: [],
      categories: [],
      identityVerified: true,
    });
    expect(publicApp.applicationId).toBeDefined();

    // Department application allows empty categories/services.
    user.providerProfile = null;
    const inv = await invitations.createInvitation('admin-1', {
      email: 'applicant@example.com',
      destination: 'marketing',
    });
    const invitedApp = await providerService.apply(user.id, {
      kind: 'general',
      destination: 'marketing',
      city: 'جدة',
      requestedCategories: [],
      requestedServices: [],
      deliveryModes: ['online'],
      invitationToken: inv.token,
    });
    expect(invitedApp).toMatchObject({
      onboardingVersion: 2,
      source: 'invitation',
      invitationId: inv.id,
      status: 'pending',
      destination: 'marketing',
      services: [],
      categories: [],
    });
    expect(rows[0].acceptedByUserId).toBe(user.id);

    // Rejected applicant cannot silently resubmit via apply.
    user.providerProfile = { ...invitedApp, status: 'rejected', reviewNote: 'Incomplete' };
    await expect(
      providerService.apply(user.id, {
        kind: 'general',
        destination: 'marketing',
        city: 'جدة',
        requestedCategories: [],
        requestedServices: [],
        deliveryModes: ['online'],
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects general services application with empty services or legal/marketing categories', async () => {
    const user: any = {
      id: 'u1',
      email: 'u1@example.com',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: null,
      providerProfile: null,
    };
    const providerService = new ProviderService(
      { findOne: async () => user } as never,
      {} as never,
      {} as never,
      { transaction: async (fn: any) => fn({ findOne: async () => user, update: async () => {} }) } as never,
      { findOne: async () => null } as never,
    );

    await expect(
      providerService.apply(user.id, {
        kind: 'general',
        destination: 'services',
        city: 'الرياض',
        requestedCategories: ['postPurchase'],
        requestedServices: [],
        deliveryModes: ['online'],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      providerService.apply(user.id, {
        kind: 'general',
        destination: 'services',
        city: 'الرياض',
        requestedCategories: ['legal'],
        requestedServices: [{ category: 'legal', service: 'توثيق' }],
        deliveryModes: ['online'],
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
