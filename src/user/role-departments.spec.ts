import { UserService } from "./user.service";
import { Department, Role, VerifyStatus } from "./user-entity";

describe("department assignment", () => {
  const make = () => {
    const service = Object.create(UserService.prototype) as UserService;
    const account = { id: "u", phone: "0500000000", role: Role.VIEWER,
      agentVerificationStatus: VerifyStatus.VERIFIED, departments: [Department.LEGAL], departmentPermissions: {legal:"manage"} };
    Object.assign(service, { findOne: async () => account, findOneByPhone: async () => null,
      userRepository: {create: (record: unknown) => record, save: async (record: unknown) => record} });
    return service;
  };
  it.each([Role.AGENT, Role.BROKER, Role.OWNER])("limits admin assignment of %s to property work", async role => {
    const updated = await make().updateUserDetails("u", { role, departmentPermissions: {
      offers:"manage", orders:"view", properties:"manage", financial:"manage", marketing:true, legal:true,
    }});
    expect(updated.departments?.sort()).toEqual(["finance","offers","orders","properties"]);
    expect(updated.departmentPermissions).toEqual({offers:"manage",orders:"view",properties:"manage",financial:"manage"});
  });
  it("normalizes new accounts created through the subscription form", async () => {
    const user = await make().createUser({role:Role.OWNER, phone:"0500000000", departments:[Department.MARKETING]} as never);
    expect(user.departments?.sort()).toEqual(["finance","offers","orders","properties"]);
  });
  it("removes stale grants on role-only edits", async () => {
    const user = await make().updateUserDetails("u", {role:Role.MARKETING});
    expect(user.departments).toEqual(["marketing"]);
    expect(user.departmentPermissions?.legal).toBeUndefined();
  });
});
