import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ProviderService } from './provider.service';
import { Role, User } from '../user/user-entity';
import { ServiceRequest, ServiceStatus, TargetDepartment } from '../service/service-request.entity';

describe('Provider commission 0% default, offer snapshots, scoped opportunities, and department members', () => {
  function setup() {
    const settingsStore = new Map<string, string>();
    const usersStore: any[] = [];
    const requestsStore: any[] = [];

    const settings = {
      findOne: jest.fn(async (key: string) =>
        settingsStore.has(key) ? { key, value: settingsStore.get(key)! } : null,
      ),
      batchSave: jest.fn(async (entries: Array<{ key: string; value: string }>) => {
        for (const e of entries) settingsStore.set(e.key, e.value);
        return entries;
      }),
    };

    const requestsQb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn(async () => [requestsStore, requestsStore.length]),
    };

    const usersQb = {
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn(async () => [usersStore, usersStore.length]),
    };

    const manager = {
      findOne: jest.fn(async (entity: any, opts: any) => {
        if (entity === User) return usersStore.find((u) => u.id === opts?.where?.id) || null;
        if (entity === ServiceRequest) return requestsStore.find((r) => r.id === opts?.where?.id) || null;
        return null;
      }),
      find: jest.fn(async () => []),
      create: jest.fn((_entity: any, val: any) => ({ id: 'inv-new', ...val })),
      save: jest.fn(async (_entity: any, val: any) => val),
      update: jest.fn(async (_entity: any, id: string, patch: any) => {
        const u = usersStore.find((item) => item.id === id);
        if (u) Object.assign(u, patch);
      }),
    };

    const service = new ProviderService(
      {
        findOne: async (opts: any) => usersStore.find((u) => u.id === opts?.where?.id) || null,
        findAndCount: async () => [usersStore, usersStore.length],
        createQueryBuilder: jest.fn(() => usersQb),
      } as never,
      {
        createQueryBuilder: jest.fn(() => requestsQb),
        findOne: async (opts: any) => requestsStore.find((r) => r.id === opts?.where?.id) || null,
      } as never,
      { findOne: async () => null, find: async () => [] } as never,
      { transaction: async (fn: any) => fn(manager) } as never,
      settings as never,
    );

    return { service, settingsStore, usersStore, requestsStore, requestsQb, usersQb, manager };
  }

  it('defaults platform commission to 0%, allows admin controls update, and resolves review omitted/null vs override', async () => {
    const { service, usersStore } = setup();

    expect(await service.getControls()).toEqual({
      notaryPlatformFee: null,
      onlineAllCities: false,
      defaultCommissionPercent: 0,
    });

    await service.saveControls({ onlineAllCities: false, defaultCommissionPercent: 0 });
    expect((await service.getControls()).notaryPlatformFee).toBeNull();

    // Old client omitting defaultCommissionPercent continues to work.
    await service.saveControls({ notaryPlatformFee: 100, onlineAllCities: true });
    expect((await service.getControls()).defaultCommissionPercent).toBe(0);

    // Admin updates global default to 10%.
    await service.saveControls({
      notaryPlatformFee: 100,
      onlineAllCities: true,
      defaultCommissionPercent: 10,
    });
    expect((await service.getControls()).defaultCommissionPercent).toBe(10);

    usersStore.push({
      id: 'p1',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(),
      providerProfile: {
        onboardingVersion: 2,
        applicationId: 'app-1',
        destination: 'services',
        status: 'pending',
        kind: 'general',
        city: 'الرياض',
        deliveryModes: ['online'],
        requestedCategories: ['postPurchase'],
        requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
        categories: [],
        services: [],
        submittedAt: new Date().toISOString(),
      },
    });

    // Omitted agreementValue uses global default (10%).
    const reviewedDefault = await service.review(
      'p1',
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
      },
      'admin',
    );
    expect(reviewedDefault.effectiveCommissionPercent).toBe(10);

    // Explicit override (5%) takes precedence.
    const reviewedOverride = await service.review(
      'p1',
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        agreementValue: 5,
      },
      'admin',
    );
    expect(reviewedOverride.effectiveCommissionPercent).toBe(5);

    // Explicit null clears override back to global default.
    const cleared = await service.review(
      'p1',
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        agreementValue: null,
      },
      'admin',
    );
    expect(cleared.effectiveCommissionPercent).toBe(10);
  });

  it('requires 10..2000 char description, snapshots commission/netEarnings, and keeps accepted offer terms stable on assign', async () => {
    const { service, usersStore, requestsStore } = setup();

    usersStore.push({
      id: 'p1',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(),
      providerProfile: {
        onboardingVersion: 2,
        applicationId: 'app-1',
        destination: 'services',
        status: 'approved',
        kind: 'general',
        city: 'الرياض',
        deliveryModes: ['online'],
        requestedCategories: ['postPurchase'],
        requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
        categories: ['postPurchase'],
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        agreementType: 'percentage',
        minOffer: 0,
        maxOffer: 100000,
        submittedAt: new Date().toISOString(),
      },
    });
    requestsStore.push({
      id: 'req-1',
      userId: 'customer-1',
      category: 'postPurchase',
      serviceType: 'الغاز',
      city: 'الرياض',
      status: ServiceStatus.PENDING,
      assignedAgentId: null,
      metadata: {},
    });

    // Rejects missing or <10 char trimmed note.
    await expect(
      service.offer('req-1', 'p1', { amount: 1000, deliveryMode: 'online', note: '   short   ' }),
    ).rejects.toThrow(BadRequestException);

    // Default 0% -> commission 0, netEarnings 1000.
    const offer = await service.offer('req-1', 'p1', {
      amount: 1000,
      deliveryMode: 'online',
      note: '  Complete gas connection and safety check  ',
    });
    expect(offer).toMatchObject({
      providerId: 'p1',
      amount: 1000,
      commissionPercent: 0,
      commission: 0,
      netEarnings: 1000,
      note: 'Complete gas connection and safety check',
    });

    requestsStore.push({ ...requestsStore[0], id: 'req-round', metadata: {} });
    usersStore[0].providerProfile.agreementValue = 10;
    const rounded = await service.offer('req-round', 'p1', {
      amount: 100.05, deliveryMode: 'online', note: 'Complete gas connection and safety check',
    });
    expect(rounded.commission).toBe(10.01);
    expect(rounded.netEarnings).toBe(90.04);
    delete usersStore[0].providerProfile.agreementValue;
    await expect(service.offer('req-round', 'p1', {
      amount: 100, deliveryMode: 'online', note: 'x'.repeat(2001),
    })).rejects.toThrow('2000');

    // Admin later changes global default to 15% before assigning.
    await service.saveControls({
      notaryPlatformFee: 100,
      onlineAllCities: true,
      defaultCommissionPercent: 15,
    });

    const assigned = await service.assign('req-1', 'p1');
    expect(assigned.total).toBe(1000);
    expect(requestsStore[0].metadata.providerSelection.platformFee).toBe(0);
  });

  it('excludes legal/marketing aliases before pagination on services scope, sanitizes summary, and computes canOffer per exact service grant', async () => {
    const { service, usersStore, requestsStore, requestsQb } = setup();

    usersStore.push({
      id: 'p1',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(),
      providerProfile: {
        onboardingVersion: 2,
        applicationId: 'app-1',
        destination: 'services',
        status: 'approved',
        kind: 'general',
        city: 'الرياض',
        deliveryModes: ['online'],
        requestedCategories: ['postPurchase'],
        requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
        categories: ['postPurchase'],
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        agreementType: 'percentage',
        minOffer: 0,
        maxOffer: 100000,
        submittedAt: new Date().toISOString(),
      },
    });

    requestsStore.push(
      {
        id: 'r-match',
        userId: 'c1',
        category: 'postPurchase',
        targetDepartment: TargetDepartment.REAL_ESTATE,
        serviceType: 'الغاز',
        city: 'الرياض',
        district: 'النرجس',
        quantity: 1,
        description: 'Gas setup',
        clientName: 'Secret Name',
        phone: '0500000000',
        documentIds: ['doc-1'],
        metadata: { requestedDeliveryMode: 'online', providerOffers: { other: { amount: 50 } } },
        createdAt: new Date(),
      },
      {
        id: 'r-other-service',
        userId: 'c2',
        category: 'postPurchase',
        targetDepartment: TargetDepartment.REAL_ESTATE,
        serviceType: 'خدمة التنظيف',
        city: 'الرياض',
        district: 'الياسمين',
        quantity: 1,
        description: 'Cleaning',
        clientName: 'Secret 2',
        phone: '0511111111',
        metadata: {},
        createdAt: new Date(),
      },
      {
        id: 'r-marketing-alias',
        userId: 'c3',
        category: 'marketing_services',
        targetDepartment: TargetDepartment.REAL_ESTATE,
        serviceType: 'حملة',
        city: 'الرياض',
        district: 'العليا',
        quantity: 1,
        metadata: {},
        createdAt: new Date(),
      },
    );

    const res = await service.opportunities('p1', 1, { scope: 'services' });
    // SQL exclusion must run before pagination (skip).
    expect(requestsQb.andWhere.mock.invocationCallOrder.at(-1)).toBeLessThan(
      requestsQb.skip.mock.invocationCallOrder[0],
    );
    const whereClauses = requestsQb.andWhere.mock.calls.map((c: any[]) => String(c[0])).join('\n');
    expect(whereClauses).toContain('marketing');
    expect(whereClauses).toContain('legal');

    // Marketing alias excluded; other general service shown with canOffer: false; matched service has canOffer: true.
    expect(res.items.map((i: any) => i.id)).toEqual(['r-match', 'r-other-service']);
    expect(res.items[0].canOffer).toBe(true);
    expect(res.items[1].canOffer).toBe(false);

    // No PII or private fields leaked.
    expect((res.items[0] as any).phone).toBeUndefined();
    expect((res.items[0] as any).clientName).toBeUndefined();
    expect((res.items[0] as any).documentIds).toBeUndefined();
    expect((res.items[0] as any).metadata).toBeUndefined();
  });

  it('authorizes department-members strictly for admin/department staff and exposes only active sanitized members', async () => {
    const { service, usersStore } = setup();

    usersStore.push({
      id: 'm1',
      firstName: 'Ali',
      lastName: 'Hassan',
      email: 'ali@example.com',
      phone: '0501234567',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(),
      providerProfile: {
        onboardingVersion: 2,
        applicationId: 'app-m1',
        destination: 'marketing',
        status: 'approved',
        kind: 'general',
        city: 'الرياض',
        deliveryModes: ['online'],
        requestedCategories: [],
        requestedServices: [],
        categories: [],
        services: [],
        registrationAnswers: { secret: 'private' },
        licenseNumber: 'LIC-123',
        identityVerified: true,
        submittedAt: new Date().toISOString(),
      },
    });

    // External provider or wrong-department staff cannot view department-members.
    await expect(
      service.departmentMembers('marketing', 1, { id: 'm1', role: Role.VIEWER, departments: [], departmentPermissions: {} }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.departmentMembers('marketing', 1, { id: 'l1', role: Role.LEGAL, departments: ['legal'], departmentPermissions: {} }),
    ).rejects.toThrow(ForbiddenException);

    // Marketing staff & admin can view, with email/phone/private registration fields stripped.
    const res = await service.departmentMembers('marketing', 1, {
      id: 'mkt-staff',
      role: Role.EMPLOYEE,
      departments: ['marketing'],
      departmentPermissions: { marketing: 'view' },
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({
      id: 'm1',
      firstName: 'Ali',
      lastName: 'Hassan',
      providerProfile: {
        destination: 'marketing',
        status: 'approved',
        activationState: 'active',
        city: 'الرياض',
      },
    });
    expect((res.items[0] as any).email).toBeUndefined();
    expect((res.items[0] as any).phone).toBeUndefined();
    expect((res.items[0].providerProfile as any).registrationAnswers).toBeUndefined();
    expect((res.items[0].providerProfile as any).licenseNumber).toBeUndefined();
  });
});
