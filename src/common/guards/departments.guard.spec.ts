import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SettingsService } from '../../settings/settings.service';
import { Role } from '../../user/user-entity';
import { departmentAccess } from '../../service/department-access';
import { Departments } from '../decorators/departments.decorators';
import { DepartmentsGuard } from './departments.guard';

function check(role: Role, departments: string[], allowed = '') {
  const user = { role, departments: ['marketing', 'legal'] };
  @Departments(...departments)
  class TestController {
    list() {}
  }
  const settings = {
    findOne: async (key: string) => ({ value: key.startsWith('ui_') ? 'true' : allowed }),
  } as unknown as SettingsService;
  const context = {
    getHandler: () => TestController.prototype.list, getClass: () => TestController,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  return new DepartmentsGuard(new Reflector(), settings).canActivate(context);
}

describe('broker department boundaries', () => {
  it.each(['marketing', 'legal'])('protects internal %s even with broad settings or stale membership', async dept => {
    for (const role of [Role.AGENT, Role.BROKER]) {
      expect(departmentAccess({ role, departments: [dept] } as never, dept)).toBe(false);
      await expect(check(role, [dept])).rejects.toThrow(ForbiddenException);
      await expect(check(role, [dept], 'marketing,legal,properties')).rejects.toThrow(ForbiddenException);
    }
    await expect(check(Role.EMPLOYEE, [dept])).resolves.toBe(true);
    await expect(check(Role.ADMIN, [dept])).resolves.toBe(true);
  });

  it('keeps valid alternatives on shared routes', async () => {
    await expect(check(Role.AGENT, ['properties', 'legal'], 'properties')).resolves.toBe(true);
    await expect(check(Role.AGENT, ['properties', 'legal'], 'legal')).rejects.toThrow(ForbiddenException);
    await expect(check(Role.AGENT, ['finance'])).resolves.toBe(true);
  });
});

describe('workspace role boundaries', () => {
  it.each([Role.AGENT, Role.BROKER, Role.OWNER])('%s has property tools without staff access', async role => {
    for (const dept of ['properties', 'offers', 'orders', 'finance']) {
      await expect(check(role, [dept])).resolves.toBe(true);
    }
    for (const dept of ['legal', 'marketing']) {
      await expect(check(role, [dept])).rejects.toThrow(ForbiddenException);
    }
  });
  it('does not merge specialist roles with old departments', async () => {
    await expect(check(Role.LEGAL, ['marketing'])).rejects.toThrow(ForbiddenException);
    await expect(check(Role.MARKETING, ['legal'])).rejects.toThrow(ForbiddenException);
  });
});
