import { validateSync } from "class-validator";
import { Role } from "../../user/user-entity";
import { ROLES_KEY } from "../../common/decorators/roles.decorators";
import { ManagementPackageController } from "./management-package.controller";
import { ManagementPackageService } from "./management-package.service";
import { ManagementPackage } from "./management-package.entity";
import { UpdateManagementPackageDto } from "./dto/create-management-package.dto";
import { CreateSubscriptionDto } from "../dto/create-subscription.dto";

describe("Free package controls", () => {
  it("limits the bulk change to administrators and preserves configured prices and durations", async () => {
    const builder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 2 }),
    };
    const service = new ManagementPackageService({createQueryBuilder: () => builder} as never);
    const controller = new ManagementPackageController(service);
    expect(Reflect.getMetadata(ROLES_KEY, Reflect.get(controller, "makeAllFree"))).toEqual([Role.ADMIN]);
    expect(await controller.makeAllFree()).toEqual({ updated: 2 });
    expect(builder.update).toHaveBeenCalledWith(ManagementPackage);
    expect(builder.set).toHaveBeenCalledWith({isFree:true});
  });

  it.each([0, -1, 0.5, 36501])("rejects invalid durations (%s days)", duration => {
    const pkg = Object.assign(new UpdateManagementPackageDto(), {durationDays:duration});
    const grant = Object.assign(new CreateSubscriptionDto(), {freePeriodDays:duration, startDate:new Date()});
    expect(validateSync(pkg).map(error => error.property)).toContain("durationDays");
    expect(validateSync(grant).map(error => error.property)).toContain("freePeriodDays");
  });

  it("can return to saved prices and calendar billing", () => {
    const pkg = Object.assign(new UpdateManagementPackageDto(), {isFree:false, durationDays:null});
    expect(validateSync(pkg)).toEqual([]);
  });
});
