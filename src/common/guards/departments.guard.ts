import { CanActivate, ExecutionContext, Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DEPARTMENTS_KEY } from '../decorators/departments.decorators';
import { SKIP_DEPARTMENTS_GUARD_KEY } from '../decorators/skip-departments.decorator';
import { deniedDepartment, isPropertyAccount, roleAllowsWorkspace } from '../../service/department-access';
import { Role } from '../../user/user-entity';
import { SettingsService } from '../../settings/settings.service';

@Injectable()
export class DepartmentsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly settingsService: SettingsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const shouldSkip = this.reflector.getAllAndOverride<boolean>(SKIP_DEPARTMENTS_GUARD_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (shouldSkip) return true;

    const requiredDepartments = this.reflector.getAllAndOverride<string[]>(DEPARTMENTS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredDepartments || requiredDepartments.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest();
    const user = req.user;

    if (!user) {
      return false;
    }

    // Admin has access to all departments.
    if (user.role === Role.ADMIN) return true;

    const eligibleDepartments = requiredDepartments.filter(
      department => roleAllowsWorkspace(user.role, department),
    );
    if (!eligibleDepartments.length) throw new ForbiddenException('Access denied');

    const permissions = user.departmentPermissions || {};
    const allowed = eligibleDepartments.filter(department => !deniedDepartment(user, department));
    if (!allowed.length) throw new ForbiddenException('Access denied');

    // The optional agent allow-list can only narrow the property workspace.
    if (user.role === Role.AGENT) {
      const agentsAllAccessFlag = await this.settingsService.findOne('ui_show_agents_all_departments_access');
      if (agentsAllAccessFlag?.value === 'true') {
        const allowedDeptsSetting = await this.settingsService.findOne('txt_agents_accessible_departments');
        if (allowedDeptsSetting?.value) {
          const allowedDepts = allowedDeptsSetting.value.split(',').map((d: string) => d.trim()).filter(Boolean);
          if (!allowed.some((d) => allowedDepts.includes(d))) throw new ForbiddenException('Access denied');
        }
      }
    }

    // Module availability enforcement (backend-side).
    // If a module is disabled, treat it as not found. If it's "soon", forbid access.
    for (const department of allowed) {
      const flag = await this.settingsService.findOne(`module_${department}`);
      const status = flag?.value || 'enabled';
      if (status === 'disabled') {
        throw new NotFoundException('Resource not found');
      }
      if (status === 'soon') {
        const msg = await this.settingsService.findOne(`module_${department}_message`);
        throw new ForbiddenException(msg?.value || 'Coming soon');
      }
    }

    const userDepartments = Array.isArray(user.departments) ? user.departments : [];
    if (isPropertyAccount(user.role)) return true;
    const departmentPermissions = permissions;

    const hasAccess = allowed.some((department) =>
      user.role === department || user.role === department + '_admin' ||
      userDepartments.includes(department) ||
      departmentPermissions[department] === true ||
      departmentPermissions[department] === 'manage' ||
      departmentPermissions[department] === 'view'
    );

    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }

    return true;
  }
}
