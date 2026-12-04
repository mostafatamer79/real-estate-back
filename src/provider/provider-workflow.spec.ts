import { ProviderService } from "./provider.service";
import { User, Role } from "../user/user-entity";
import {
  ServiceRequest,
  ServiceStatus,
} from "../service/service-request.entity";

describe("provider application, approval and offer workflow", () => {
  it("keeps invited application pending until admin review and snapshots offer under provider ID", async () => {
    const user = {
      id: "provider",
      email: "provider@example.com",
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(),
      providerProfile: null,
    } as unknown as User;
    const request = {
      id: "request",
      category: "postPurchase",
      serviceType: "الغاز",
      city: "الرياض",
      userId: "customer",
      status: ServiceStatus.PENDING,
      assignedAgentId: null,
      metadata: {},
    };
    const users = {
      findOne: async () => user,
      update: jest.fn(async (_id, patch) => Object.assign(user, patch)),
    };
    const manager = {
      update: jest.fn(async (_entity, _id, patch) =>
        Object.assign(user, patch),
      ),
      findOne: async (entity) => (entity === User ? user : request),
      find: async () => [],
      save: jest.fn(async (_entity, value) => value),
    };
    const db = { transaction: async (fn) => fn(manager) };
    const service = new ProviderService(
      users as never,
      {} as never,
      {} as never,
      db as never,
      { findOne: async () => null } as never,
      {
        claimForApplication: async () => ({
          id: "invite",
          invitedBy: "admin",
          destination: "services",
        }),
      } as never,
    );
    const application = await service.apply(user.id, {
      kind: "general",
      destination: "services",
      city: "الرياض",
      requestedCategories: ["postPurchase"],
      requestedServices: [{ category: "postPurchase", service: "الغاز" }],
      deliveryModes: ["online"],
      invitationToken: "invite-token",
    });
    expect(application).toMatchObject({
      status: "pending",
      categories: [],
      services: [],
      requestedCategories: ["postPurchase"],
      requestedServices: [{ category: "postPurchase", service: "الغاز" }],
      activationState: "pending_review",
    });
    await service.review(
      user.id,
      {
        status: "approved",
        destination: "services",
        services: [{ category: "postPurchase", service: "الغاز" }],
        agreementType: "percentage",
        agreementValue: 10,
        minOffer: 50,
        maxOffer: 500,
      },
      "admin",
    );
    expect(user.role).toBe(Role.VIEWER);
    const result = await service.offer("request", user.id, {
      amount: 100,
      deliveryMode: "online",
      note: "تنفيذ خدمة الغاز مع الفحص الكامل",
    });
    expect(result).toMatchObject({
      providerId: user.id,
      amount: 100,
      commissionPercent: 10,
      commission: 10,
      netEarnings: 90,
    });
    expect(request.metadata).toMatchObject({
      providerOffers: { provider: { amount: 100, deliveryMode: "online" } },
    });
    await expect(
      service.offer("request", user.id, {
        amount: 100,
        deliveryMode: "online",
        note: "محاولة تقديم عرض مكرر على نفس الطلب",
      }),
    ).rejects.toThrow("already exists");
    expect(manager.save).toHaveBeenCalledWith(
      ServiceRequest,
      expect.objectContaining({ id: "request" }),
    );
  });
});
