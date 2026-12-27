import { Reflector } from "@nestjs/core";
import { CustomerServiceFeedbackController } from "../../customer-service-feedback/customer-service-feedback.controller";
import { InfoContentController } from "../../info-content/info-content.controller";
import { ALLOW_UNVERIFIED_KEY } from "../decorators/allow-unverified.decorator";
import { IS_PUBLIC_KEY } from "../decorators/public.decorator";
import { SKIP_SUBSCRIPTION_GUARD_KEY } from "../decorators/skip-subscription.decorator";
import { ROLES_KEY } from "../decorators/roles.decorators";
import { Role } from "../../user/user-entity";

const feedback = CustomerServiceFeedbackController.prototype;
const info = InfoContentController.prototype;
const reflector = new Reflector();

describe("public support and policies", () => {
  it("does not require a subscription for the guest form or public policies even after login", () => {
    for (const handler of [
      Reflect.get(feedback, "create"),
      Reflect.get(feedback, "getComplaintPolicy"),
      Reflect.get(info, "getPublished"),
    ]) {
      expect(reflector.get(IS_PUBLIC_KEY, handler)).toBe(true);
      expect(reflector.get(SKIP_SUBSCRIPTION_GUARD_KEY, handler)).toBe(true);
    }
    expect(reflector.get(ALLOW_UNVERIFIED_KEY, Reflect.get(feedback, "create"))).toBe(true);
  });

  it("keeps the register, administrative content and policy writes restricted", () => {
    for (const handler of [
      Reflect.get(feedback, "list"),
      Reflect.get(feedback, "updateComplaintPolicy"),
      Reflect.get(info, "getAll"),
      Reflect.get(info, "setVisibility"),
    ]) {
      expect(reflector.get(IS_PUBLIC_KEY, handler)).toBeUndefined();
      expect(reflector.get(ROLES_KEY, handler)).toEqual([Role.ADMIN]);
    }
  });
});
