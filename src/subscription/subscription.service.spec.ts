import { Test, TestingModule } from "@nestjs/testing";
import { SubscriptionService } from "./subscription.service";
import { getRepositoryToken } from "@nestjs/typeorm";
import {
  Subscription,
  SubscriptionStatus,
  SubscriptionType,
  PaymentMethod,
} from "./subscription.entity";
import { User } from "../user/user-entity";
import { Property } from "../property/entities/property.entity";
import { Unit } from "../property/entities/unit.entity";
import { ManagementPackageService } from "./management-package/management-package.service";
import { ManagementPackage } from "./management-package/management-package.entity";
import { CreateSubscriptionDto } from "./dto/create-subscription.dto";
import { SettingsService } from "../settings/settings.service";

describe("SubscriptionService", () => {
  let service: SubscriptionService;

  const manager = {
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn(),
  };
  const mockSubscriptionRepository = {
    manager: { transaction: jest.fn((callback: (tx: typeof manager) => Promise<Subscription>) => callback(manager)) },
    findOne: jest.fn(),
    create: jest.fn().mockImplementation((dto) => dto),
    save: jest
      .fn()
      .mockImplementation((sub) => Promise.resolve({ id: "sub-id", ...sub })),
  };

  const mockUserRepository = {
    findOne: jest.fn(),
    save: jest.fn().mockImplementation(async (user) => user),
  };
  const mockPropertyRepository = {
    findOne: jest.fn().mockResolvedValue({ id: "prop-id" }),
  };
  const mockUnitRepository = {
    findOne: jest.fn().mockResolvedValue({ id: "unit-id" }),
  };

  const mockPackageService = {
    findOne: jest.fn(),
  };

  const mockSettingsService = {
    findOne: jest.fn().mockResolvedValue(null),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    manager.findOne.mockImplementation((_entity, options: unknown): unknown => mockUserRepository.findOne(options));
    manager.find.mockResolvedValue([]);
    manager.save.mockImplementation((entity, row: unknown): unknown =>
      entity === User ? mockUserRepository.save(row) : mockSubscriptionRepository.save(row));
    mockUserRepository.findOne.mockResolvedValue({ id:"user-id", role:"owner", departments:[], departmentPermissions:{} });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionService,
        {
          provide: getRepositoryToken(Subscription),
          useValue: mockSubscriptionRepository,
        },
        {
          provide: getRepositoryToken(User),
          useValue: mockUserRepository,
        },
        {
          provide: getRepositoryToken(Property),
          useValue: mockPropertyRepository,
        },
        {
          provide: getRepositoryToken(Unit),
          useValue: mockUnitRepository,
        },
        {
          provide: ManagementPackageService,
          useValue: mockPackageService,
        },
        {
          provide: SettingsService,
          useValue: mockSettingsService,
        },
      ],
    }).compile();

    service = module.get<SubscriptionService>(SubscriptionService);
  });

  it("keeps a manual trial active until it is revoked, then checks normal subscriptions", async () => {
    mockUserRepository.findOne.mockResolvedValueOnce({
      id: "trial-user",
      role: "viewer",
      hasFreeTrial: true,
    } as never);
    expect(await service.getSubscriptionStatus("trial-user")).toMatchObject({
      active: true,
      hasFreeTrial: true,
    });
    mockUserRepository.findOne.mockResolvedValueOnce({
      id: "trial-user",
      role: "viewer",
      hasFreeTrial: false,
    } as never);
    mockSubscriptionRepository.findOne.mockResolvedValue(null);
    expect(await service.getSubscriptionStatus("trial-user")).toMatchObject({
      active: false,
    });
  });

  it.each(["agent","owner","broker"])("activates a mixed package without extra staff access for %s", async role => {
    const account = {id:"u", role, departments:[], departmentPermissions:{financial:"none", orders:"view"}};
    mockUserRepository.findOne.mockResolvedValue(account);
    mockPackageService.findOne.mockResolvedValue({isActive:true, monthlyPrice:100,
      administrations:["admin.dept.offers","admin.dept.orders","admin.dept.finance","admin.dept.legal","admin.dept.marketing","admin.dept.hr"]});
    const sub = await service.create("u", {packageId:"pkg", status:SubscriptionStatus.ACTIVE,
      subscriptionType:SubscriptionType.MONTHLY, startDate:new Date(), paymentMethod:PaymentMethod.MADA}, true);
    expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
    expect(account.departments).toEqual(["offers","orders"]);
    expect(account.departmentPermissions).toEqual({financial:"none", orders:"view", offers:true});
  });
  it("rejects admin custom selections outside the target role before saving", async () => {
    mockUserRepository.findOne.mockResolvedValue({role:"owner"});
    await expect(service.create("u", {selectedDepartments:["admin.dept.marketing"], subscriptionType:SubscriptionType.MONTHLY,
      startDate:new Date(), paymentMethod:PaymentMethod.MADA}, true)).rejects.toThrow(/الدور/);
  });
  it("checks the current role again when the gateway confirms payment", async () => {
    const account = {id:"u", role:"legal", departments:[], departmentPermissions:{}};
    const manager = {findOne: jest.fn().mockResolvedValueOnce({id:"s", userId:"u", status:SubscriptionStatus.PENDING,
      amount:100, selectedDepartments:["marketing","legal","offers","employees"]}).mockResolvedValueOnce(account),
      save: async (_entity: unknown, record: unknown) => record};
    await service.activateVerifiedPayment("s","u","order",PaymentMethod.MADA,manager as never);
    expect(account.departments).toEqual(["legal"]);
    expect(account.departmentPermissions).toEqual({legal:true});
  });
  it("does not grant staff marketing access to an approved photography provider on renewal", async () => {
    const account = {role:"broker", providerProfile:{status:"approved", destination:"marketing"}, departments:[], departmentPermissions:{}};
    mockUserRepository.findOne.mockResolvedValue(account);
    mockSubscriptionRepository.findOne.mockResolvedValueOnce({id:"s", userId:"u", status:SubscriptionStatus.EXPIRED,
      managementPackage:{administrations:["marketing","properties"]}});
    await service.update("s","admin",{status: SubscriptionStatus.ACTIVE},true);
    expect(account.departments).toEqual(["properties"]);
    expect(account.departmentPermissions).toEqual({properties:true});
  });

  it("keeps provider specialties separate from staff permissions on free packages", async () => {
    const account = {role:"user", providerProfile:{status:"pending", destination:"marketing"}, departments:[], departmentPermissions:{}};
    mockUserRepository.findOne.mockResolvedValue(account);
    mockPackageService.findOne.mockResolvedValue({isActive:true, monthlyPrice:0, administrations:["admin.dept.marketing"]});
    const dto = {packageId:"pkg", subscriptionType:SubscriptionType.MONTHLY, startDate:new Date(), paymentMethod:PaymentMethod.MADA};
    await expect(service.create("u", dto)).rejects.toThrow(/الدور/);
    account.providerProfile.status = "approved";
    expect(await service.eligibleDepartments("u")).toEqual(["marketing","employees"]);
    expect((await service.create("u", dto)).status).toBe(SubscriptionStatus.ACTIVE);
    expect(account.departments).toEqual([]);
    expect(account.departmentPermissions).toEqual({});
  });

  it("rechecks eligibility when an admin activates a pending subscription after a role change", async () => {
    mockUserRepository.findOne.mockResolvedValue({role:"owner"});
    mockSubscriptionRepository.findOne.mockResolvedValueOnce({id:"s", userId:"u", status:SubscriptionStatus.PENDING,
      amount:99, managementPackage:{administrations:["marketing"]}});
    await expect(service.activate("s","admin",undefined,true)).rejects.toThrow(/الدور/);
  });

  it("does not let an employee acquire directory permissions through a subscription", async () => {
    const account = {role:"employee", departments:["legal"], departmentPermissions:{legal:"view"}};
    mockUserRepository.findOne.mockResolvedValue(account);
    mockSubscriptionRepository.findOne.mockResolvedValueOnce({id:"s", userId:"u", status:SubscriptionStatus.PENDING,
      amount:99, managementPackage:{administrations:["marketing","legal","employees"]}});
    await service.activate("s","admin",undefined,true);
    expect(account.departments).toEqual(["legal"]);
    expect(account.departmentPermissions).toEqual({legal:"view"});
  });

  it("should be defined", () => {
    expect(service).toBeDefined();
  });

  it("requires gateway confirmation before a customer can activate a paid subscription", async () => {
    mockSubscriptionRepository.findOne.mockResolvedValue({
      id: "sub-id",
      userId: "user-id",
      amount: 100,
      status: SubscriptionStatus.PENDING,
    });
    await expect(service.activate("sub-id", "user-id")).rejects.toThrow(
      "gateway",
    );
  });

  it("does not honor a customer-provided active status on a paid subscription", async () => {
    mockPackageService.findOne.mockResolvedValue({
      id: "pkg-id",
      isActive: true,
      monthlyPrice: 100,
      yearlyPrice: 1000,
    });
    const subscription = await service.create("user-id", {
      packageId: "pkg-id",
      subscriptionType: SubscriptionType.MONTHLY,
      paymentMethod: PaymentMethod.CREDIT_CARD,
      startDate: new Date(),
      amount: 0,
      status: SubscriptionStatus.ACTIVE,
    });
    expect(subscription.status).toBe(SubscriptionStatus.PENDING);
  });

  it("does not let customers change billing or access through subscription updates", async () => {
    mockSubscriptionRepository.findOne.mockResolvedValue({
      id: "sub-id",
      userId: "user-id",
      amount: 100,
      status: SubscriptionStatus.PENDING,
    });
    await expect(
      service.update("sub-id", "user-id", {
        status: SubscriptionStatus.ACTIVE,
        noExpiry: true,
      }),
    ).rejects.toThrow("administrator");
  });

  it("requires a ready-made active package for customer subscriptions", async () => {
    const dto = { startDate: new Date(), paymentMethod: PaymentMethod.CREDIT_CARD, subscriptionType: SubscriptionType.MONTHLY };
    await expect(service.create("user-id", dto)).rejects.toThrow("ready-made");
    mockPackageService.findOne.mockResolvedValueOnce({ id: "inactive", isActive: false });
    await expect(service.create("user-id", { ...dto, packageId: "inactive" })).rejects.toThrow("unavailable");
    await expect(service.create("user-id", { ...dto, packageId: "pkg-id", subscriptionType: SubscriptionType.CUSTOM })).rejects.toThrow("monthly or yearly");
    await expect(service.create("user-id", { ...dto, packageId: "pkg-id", subscriptionType: undefined })).rejects.toThrow("monthly or yearly");
  });

  const plan = {
    packageId: "pkg", subscriptionType: SubscriptionType.MONTHLY,
    startDate: new Date("2099-01-01"), paymentMethod: PaymentMethod.MADA,
    paymentReference: "invented", amount: 0,
  };

  it.each([
    { isFree: true, monthlyPrice: 99 },
    { monthlyPrice: "10.00", discount: "100.00" },
    { monthlyPrice: "0.01", discount: "99.00" },
  ])("activates a free quote from today under a user lock and reuses it on retries %j", async pricing => {
    mockPackageService.findOne.mockResolvedValue({ ...pricing, isActive:true, durationDays: 17, administrations:["offers"] });
    const first = await service.create("user-id", { ...plan });
    expect(first).toMatchObject({ amount:0, status:SubscriptionStatus.ACTIVE, durationDays:17 });
    expect(first.paymentReference).toBeFalsy();
    expect(first.paymentMethod).toBeFalsy();
    expect(first.paidAt).toBeFalsy();
    expect(first.startDate.getTime()).toBeLessThanOrEqual(Date.now());
    expect(first.endDate.getTime() - first.startDate.getTime()).toBe(17 * 86400000);
    expect(manager.findOne).toHaveBeenCalledWith(User, expect.objectContaining({lock: {mode:"pessimistic_write"}}));
    manager.find.mockResolvedValue([first]);
    expect(await service.create("user-id", { ...plan })).toEqual(first);
    expect(mockSubscriptionRepository.save).toHaveBeenCalledTimes(1);
  });

  it("only lets an administrator grant a free period without changing the package", async () => {
    mockPackageService.findOne.mockResolvedValue({ monthlyPrice: 123, isActive:true, administrations:["offers"] });
    const grant = { ...plan, freePeriodDays: 9, userId:"user-id", noExpiry:true };
    await expect(service.create("user-id", grant)).rejects.toThrow(/administrator/);
    const sub = await service.create("user-id", grant, true);
    expect(sub).toMatchObject({amount:0, noExpiry:false, durationDays:9, status:SubscriptionStatus.ACTIVE});
    expect(sub.endDate.getTime() - sub.startDate.getTime()).toBe(9 * 86400000);
    expect(await service.create("user-id", {...plan})).toMatchObject({amount:123,status:SubscriptionStatus.PENDING});
  });

  it("preserves a paid scheduled start and applies the saved duration on delayed settlement", async () => {
    mockPackageService.findOne.mockResolvedValue({ monthlyPrice:123, durationDays:16, isActive:true });
    const sub = await service.create("user-id", {...plan});
    expect(sub.startDate).toEqual(plan.startDate);
    expect(sub.paymentReference).toBeUndefined();
    manager.findOne.mockResolvedValueOnce({...sub,startDate:new Date("2001-01-01")});
    const saved = await service.activateVerifiedPayment("sub-id", "user-id", "order", PaymentMethod.MADA, manager as never);
    expect(saved.endDate.getTime() - saved.startDate.getTime()).toBe(16 * 86400000);
  });

  it("does not silently replace an active paid plan with an individual free grant", async () => {
    mockPackageService.findOne.mockResolvedValue({ monthlyPrice:123, isActive:true });
    manager.find.mockResolvedValue([{packageId:"pkg", amount:123, status: SubscriptionStatus.ACTIVE}]);
    await expect(service.create("user-id", {...plan, freePeriodDays: 10}, true)).rejects.toThrow();
    expect(mockSubscriptionRepository.save).not.toHaveBeenCalled();
  });

  it("rejects inactive accounts and mismatched department links before free activation", async () => {
    mockPackageService.findOne.mockResolvedValue({monthlyPrice:0, isActive:true, administrations:["offers"]});
    mockUserRepository.findOne.mockResolvedValueOnce({role:"owner",isActive:false});
    await expect(service.create("user-id", {...plan})).rejects.toThrow();
    await expect(service.create("user-id", {...plan,departmentSlug:"legal"})).rejects.toThrow();
    expect(mockSubscriptionRepository.save).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", "abc", -1])("does not grant free access on malformed price %p", async monthlyPrice => {
    mockPackageService.findOne.mockResolvedValue({ monthlyPrice, isActive:true });
    await expect(service.create("user-id", { ...plan })).rejects.toThrow();
    expect(mockSubscriptionRepository.save).not.toHaveBeenCalled();
  });

  describe("discount billing period", () => {
    it.each([
      ["yearly", SubscriptionType.MONTHLY, 100],
      ["yearly", SubscriptionType.YEARLY, 900],
      ["monthly", SubscriptionType.YEARLY, 1000],
      ["monthly", SubscriptionType.MONTHLY, 90],
      ["both", SubscriptionType.MONTHLY, 90],
      ["both", SubscriptionType.YEARLY, 900],
    ])(
      "applies %s discount only to the eligible %s charge",
      async (discountPeriod, subscriptionType, expected) => {
        mockPackageService.findOne.mockResolvedValue({
          id: "pkg-id",
      isActive: true,
          monthlyPrice: 100,
          yearlyPrice: 1000,
          discount: 10,
          discountPeriod,
        });
        const result = await service.create("user-id", {
          packageId: "pkg-id",
          subscriptionType,
          paymentMethod: PaymentMethod.CREDIT_CARD,
          startDate: new Date("2026-11-11"),
          amount: 1,
        });
        expect(result.amount).toBe(expected);
        expect(result.status).toBe(SubscriptionStatus.PENDING);
      },
    );
  });

  describe("create", () => {
    it("should calculate yearly price with discount correctly", async () => {
      const mockPackage = {
        id: "pkg-id",
      isActive: true,
        yearlyPrice: 1000,
        monthlyPrice: 100,
        discount: 10,
      } as ManagementPackage;

      mockPackageService.findOne.mockResolvedValue(mockPackage);

      const dto: CreateSubscriptionDto = {
        subscriptionType: SubscriptionType.YEARLY,
        packageId: "pkg-id",
        propertyId: "prop-id",
        paymentMethod: PaymentMethod.CREDIT_CARD,
        startDate: new Date(),
        amount: 0, // Should be overwritten
      };

      const result = await service.create("user-id", dto);

      expect(mockPackageService.findOne).toHaveBeenCalledWith("pkg-id", manager);
      // Base: 1000, Discount: 10% (100) => Final: 900
      expect(result.amount).toBe(900);
    });

    it("should calculate monthly price with discount correctly", async () => {
      const mockPackage = {
        id: "pkg-id",
      isActive: true,
        yearlyPrice: 1000,
        monthlyPrice: 100,
        discount: 10,
      } as ManagementPackage;

      mockPackageService.findOne.mockResolvedValue(mockPackage);

      const dto: CreateSubscriptionDto = {
        subscriptionType: SubscriptionType.MONTHLY,
        packageId: "pkg-id",
        propertyId: "prop-id",
        paymentMethod: PaymentMethod.CREDIT_CARD,
        startDate: new Date(),
        amount: 0, // Should be overwritten
      };

      const result = await service.create("user-id", dto);

      expect(mockPackageService.findOne).toHaveBeenCalledWith("pkg-id", manager);
      // Base: 100, Discount: 10% (10) => Final: 90
      expect(result.amount).toBe(90);
    });

    it("should calculate price correctly when no discount", async () => {
      const mockPackage = {
        id: "pkg-id",
      isActive: true,
        yearlyPrice: 1000,
        monthlyPrice: 100,
        discount: 0,
      } as ManagementPackage;

      mockPackageService.findOne.mockResolvedValue(mockPackage);

      const dto: CreateSubscriptionDto = {
        subscriptionType: SubscriptionType.YEARLY,
        packageId: "pkg-id",
        propertyId: "prop-id",
        paymentMethod: PaymentMethod.CREDIT_CARD,
        startDate: new Date(),
        amount: 0,
      };

      const result = await service.create("user-id", dto);

      expect(result.amount).toBe(1000);
    });

    it("activates a free package immediately without leaving it pending for payment", async () => {
      mockPackageService.findOne.mockResolvedValue({
        id: "free-pkg-id",
        isActive: true,
        yearlyPrice: 0,
        monthlyPrice: 0,
        discount: 0,
        administrations: ["admin.dept.real_estate"],
      } as ManagementPackage);

      const dto: CreateSubscriptionDto = {
        subscriptionType: SubscriptionType.MONTHLY,
        packageId: "free-pkg-id",
        paymentMethod: PaymentMethod.MADA,
        startDate: new Date("2026-09-15"),
        amount: 0,
      };

      const result = await service.create("user-id", dto);

      expect(result.status).toBe(SubscriptionStatus.ACTIVE);
      expect(result.paidAt).toBeUndefined();
      expect(result.paymentMethod).toBeFalsy();
      expect(mockUserRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          departments: expect.arrayContaining(["properties"]),
        }),
      );
    });
  });
});
