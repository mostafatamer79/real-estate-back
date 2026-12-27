import { ForbiddenException } from "@nestjs/common";
import { ExecutionContextHost } from "@nestjs/core/helpers/execution-context-host";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { SettingsService } from "../../settings/settings.service";
import { SubscriptionService } from "../../subscription/subscription.service";
import { Role } from "../../user/user-entity";
import { SubscriptionGuard } from "./subscription.guard";

describe("subscription access for a verified property broker", () => {
  const getSubscriptionStatus = jest.fn();
  const context = new ExecutionContextHost(
    [
      {
        method: "POST",
        user: { id: "broker", role: Role.BROKER, nafathVerifiedAt: new Date() },
      },
    ],
    class Offers {},
    function publish() {},
  );
  let guard: SubscriptionGuard;

  beforeEach(async () => {
    getSubscriptionStatus.mockReset();
    const module = await Test.createTestingModule({
      providers: [
        SubscriptionGuard,
        Reflector,
        { provide: SettingsService, useValue: { findOne: () => Promise.resolve(null) } },
        { provide: SubscriptionService, useValue: { getSubscriptionStatus } },
      ],
    }).compile();
    guard = module.get(SubscriptionGuard);
  });

  it("recognizes an active free subscription and enforces expiry", async () => {
    getSubscriptionStatus
      .mockResolvedValueOnce({ active: true, daysLeft: 14 })
      .mockResolvedValueOnce({ active: false, daysLeft: 0 });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(getSubscriptionStatus).toHaveBeenCalledWith("broker");
    await expect(guard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("does not grant access when status lookup fails", async () => {
    const error = new Error("database unavailable");
    getSubscriptionStatus.mockRejectedValueOnce(error);
    await expect(guard.canActivate(context)).rejects.toBe(error);
  });
});
