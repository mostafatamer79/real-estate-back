import { Role, User } from "../user/user-entity";

export function isPropertyAccount(role: string): boolean {
  return [Role.AGENT, Role.BROKER, Role.OWNER, "real_estate_office"].includes(role);
}

export function isServiceCustomer(role: string): boolean {
  return isPropertyAccount(role) || role === Role.USER || role === Role.VIEWER;
}

export function roleAllowsWorkspace(role: string, department: string): boolean {
  if (isPropertyAccount(role)) return ["properties", "orders", "offers", "finance"].includes(department);
  if (role === Role.LEGAL || role === Role.LEGAL_ADMIN) return department === "legal";
  if (role === Role.MARKETING || role === Role.MARKETING_ADMIN) return department === "marketing";
  if (role === Role.USER || role === Role.VIEWER) return false;
  return true;
}

export function departmentAccess(
  user: User,
  department: string,
  write = false,
): boolean {
  if (user.role === Role.ADMIN) return true;
  // A personal property workspace or a provider profile never grants the staff inbox.
  if (isServiceCustomer(user.role) || !roleAllowsWorkspace(user.role, department)) return false;
  const permission = user.departmentPermissions?.[department];
  if (permission === false || permission === "none") return false;
  if (permission === "view") return !write;
  if (permission === true || permission === "manage") return true;
  const roleDepartments: Partial<Record<Role, string>> = {
    [Role.LEGAL]: "legal",
    [Role.LEGAL_ADMIN]: "legal",
    [Role.MARKETING]: "marketing",
    [Role.MARKETING_ADMIN]: "marketing",
    [Role.FINANCE]: "finance",
    [Role.FINANCE_ADMIN]: "finance",
  };
  return (
    (user.departments || []).includes(department as never) ||
    roleDepartments[user.role] === department
  );
}

export function deniedDepartment(user: Pick<User, "departmentPermissions">, department: string) {
  const keys = department === "finance" ? ["finance", "financial"] : [department];
  return keys.some(key => {
    const grant = user.departmentPermissions?.[key];
    return grant === false || grant === "none";
  });
}
