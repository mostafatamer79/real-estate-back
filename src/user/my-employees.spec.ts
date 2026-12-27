import { UserService } from "./user.service";
import { Role } from "./user-entity";

describe("personal employee management", () => {
  const service = Object.create(UserService.prototype) as UserService;
  it("lists only the authenticated user's employees and selects display fields", async () => {
    const find = jest.fn().mockResolvedValue([]);
    Object.assign(service, {userRepository: {find}});
    await service.myEmployees("parent");
    const [options] = find.mock.calls[0];
    expect(options.where).toEqual({parentId: "parent", role: Role.EMPLOYEE});
    expect(options.select).toContain("firstName");
    expect(options.select).not.toContain("otp");
  });
  it("creates a linked employee with no platform or provider grants", async () => {
    const createUser = jest.fn().mockResolvedValue({id:"new", otp:"private"});
    Object.assign(service, {createUser});
    const result = await service.createMyEmployee("parent", {
      firstName:"A", lastName:"B", phone:"0500000000", nationalId:"1234567890",
      role: Role.ADMIN, parentId:"other", departments:["legal"], departmentPermissions:{employees:true},
      hasFreeTrial:true,
    } as never);
    const [payload] = createUser.mock.calls[0];
    expect(payload).toMatchObject({parentId:"parent", role:Role.EMPLOYEE});
    expect(payload.departmentPermissions?.employees).toBeFalsy();
    expect(payload.departments || []).toEqual([]);
    expect(payload.hasFreeTrial).toBeFalsy();
    expect(result).toEqual({id:"new"});
  });
});
