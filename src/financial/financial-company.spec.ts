import { ForbiddenException } from "@nestjs/common";
import { FinancialService } from "./financial.service";

const admin = { role: "admin" };
const owner = { id: "a", role: "owner", firstName: "A" };

function setup() {
  const service = Object.create(FinancialService.prototype);
  service.userRepository = {
    find: jest.fn().mockResolvedValue([{ id: "employee" }]),
    findOne: jest.fn().mockResolvedValue(owner),
  };
  service.transactionRepository = {
    create: (entry: object) => ({ ...entry }),
    save: jest.fn(entry => entry),
    findOne: jest.fn().mockResolvedValue({ workspaceUserId: "b" }),
  };
  return service;
}

it("reserves company selection for platform admins", async () => {
  const service = setup();
  await expect(service.listCompanies(owner)).rejects.toThrow(ForbiddenException);
  await expect(service.companyOverview(owner, "b")).rejects.toThrow(ForbiddenException);
  expect(service.userRepository.findOne).not.toHaveBeenCalled();
});

it("lists finance grants and excludes denied accounts and platform admins", async () => {
  const service = setup();
  service.userRepository.find.mockResolvedValue([owner, admin,
    { ...owner, id: "b", role: "manager", departmentPermissions: { finance: true } },
    { ...owner, id: "c", departmentPermissions: { financial: "none" } },
  ]);
  expect(await service.listCompanies(admin)).toEqual([{ id: "a", name: "A" }, { id: "b", name: "A" }]);
});

it("reads all sections under the selected account and displays invoice totals", async () => {
  const service = setup();
  service.getDashboardStats = jest.fn().mockResolvedValue({});
  service.findAll = jest.fn().mockResolvedValue([]);
  service.getAllInvoices = jest.fn().mockResolvedValue([{ total: 115, amount: 100, user: owner }]);
  const result = await service.companyOverview(admin, "a");
  for (const read of [service.getDashboardStats, service.findAll, service.getAllInvoices])
    expect(read).toHaveBeenCalledWith({ userId: "a", role: "owner" });
  expect(result.invoices[0].amount).toBe(115);
  expect(result.invoices[0]).not.toHaveProperty("user");
});

it("owns bookkeeping entries without wallet transfers and rejects foreign writes", async () => {
  const service = setup();
  const tx = await service.createExpense({ amount: 20 }, owner);
  expect(tx.workspaceUserId).toBe("a");
  expect(tx.fromUserId).toBeUndefined();
  expect(tx.toUserId).toBeUndefined();
  await service.assertUserAccess(owner, "employee");
  await expect(service.assertUserAccess(owner, "b")).rejects.toThrow(ForbiddenException);
  await expect(service.deleteTransaction("tx", owner)).rejects.toThrow(ForbiddenException);
  await expect(service.updateTransaction("tx", {}, owner)).rejects.toThrow(ForbiddenException);
});
