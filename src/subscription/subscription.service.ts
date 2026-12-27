import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { packageAmount, subscriptionEnd } from "./subscription-period";
import { Repository, EntityManager, IsNull, MoreThan, LessThanOrEqual } from "typeorm";
import {
  Subscription,
  SubscriptionStatus,
  SubscriptionType,
} from "./subscription.entity";
import { Role, User } from "../user/user-entity";
import { deniedDepartment, isPropertyAccount, roleAllowsWorkspace } from "../service/department-access";
import { computeActivationState } from "../provider/provider-activation";
import { providerLicenseExpired } from "../provider/provider-policy";
import { Department } from "../user/department.enum";
import { Property } from "../property/entities/property.entity";
import { Unit } from "../property/entities/unit.entity";
import {
  CreateSubscriptionDto,
  UpdateSubscriptionDto,
  CancelSubscriptionDto,
} from "./dto/create-subscription.dto";
import { ManagementPackageService } from "./management-package/management-package.service";
import { PaymentMethod } from "./subscription.entity";
import { SettingsService } from "../settings/settings.service";

export interface SubscriptionDepartmentPricing {
  departmentPrices: Record<string, { monthly: number; yearly: number }>;
  employeeSeatMonthlyPrice: number;
  employeeSeatYearlyPrice: number;
}

@Injectable()
export class SubscriptionService {
  private readonly administrationToDepartment: Record<string, Department> = {
    "admin.dept.real_estate": Department.PROPERTIES,
    properties: Department.PROPERTIES,
    "admin.dept.offers": Department.OFFERS,
    offers: Department.OFFERS,
    "admin.dept.orders": Department.ORDERS,
    orders: Department.ORDERS,
    "admin.dept.marketing": Department.MARKETING,
    marketing: Department.MARKETING,
    "admin.dept.legal": Department.LEGAL,
    legal: Department.LEGAL,
    "admin.dept.finance": Department.FINANCE,
    finance: Department.FINANCE,
    financial: Department.FINANCE,
    "admin.dept.hr": Department.EMPLOYEES,
    employees: Department.EMPLOYEES,
  };

  private readonly employeeDepartmentKeys = new Set([
    "admin.dept.hr",
    "employees",
  ]);
  private readonly departmentPricingSettingKey =
    "subscription_department_pricing";
  private readonly defaultDepartmentPricing: SubscriptionDepartmentPricing = {
    departmentPrices: {
      "admin.dept.real_estate": { monthly: 0, yearly: 0 },
      "admin.dept.offers": { monthly: 0, yearly: 0 },
      "admin.dept.orders": { monthly: 0, yearly: 0 },
      "admin.dept.marketing": { monthly: 0, yearly: 0 },
      "admin.dept.legal": { monthly: 0, yearly: 0 },
      "admin.dept.finance": { monthly: 0, yearly: 0 },
      "admin.dept.hr": { monthly: 0, yearly: 0 },
    },
    employeeSeatMonthlyPrice: 0,
    employeeSeatYearlyPrice: 0,
  };

  constructor(
    @InjectRepository(Subscription)
    private subscriptionRepository: Repository<Subscription>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Property)
    private propertyRepository: Repository<Property>,
    @InjectRepository(Unit)
    private unitRepository: Repository<Unit>,
    private managementPackageService: ManagementPackageService,
    private settingsService: SettingsService,
  ) {}

  async getDepartmentPricing(): Promise<SubscriptionDepartmentPricing> {
    const setting = await this.settingsService.findOne(
      this.departmentPricingSettingKey,
    );
    if (!setting?.value) return this.defaultDepartmentPricing;

    try {
      const parsed = JSON.parse(setting.value);
      return {
        departmentPrices: {
          ...this.defaultDepartmentPricing.departmentPrices,
          ...(parsed.departmentPrices || {}),
        },
        employeeSeatMonthlyPrice: Number(parsed.employeeSeatMonthlyPrice || 0),
        employeeSeatYearlyPrice: Number(parsed.employeeSeatYearlyPrice || 0),
      };
    } catch {
      return this.defaultDepartmentPricing;
    }
  }

  async updateDepartmentPricing(
    pricing: Partial<SubscriptionDepartmentPricing>,
  ): Promise<SubscriptionDepartmentPricing> {
    const current = await this.getDepartmentPricing();
    const next: SubscriptionDepartmentPricing = {
      departmentPrices: {
        ...current.departmentPrices,
        ...(pricing.departmentPrices || {}),
      },
      employeeSeatMonthlyPrice: Number(
        pricing.employeeSeatMonthlyPrice ??
          current.employeeSeatMonthlyPrice ??
          0,
      ),
      employeeSeatYearlyPrice: Number(
        pricing.employeeSeatYearlyPrice ?? current.employeeSeatYearlyPrice ?? 0,
      ),
    };

    await this.settingsService.setSetting(
      this.departmentPricingSettingKey,
      JSON.stringify(next),
      "Global subscription department and employee pricing",
    );
    return next;
  }

  // A package pays for work the account can already perform. It cannot
  // appoint staff, approve a provider or override an administrator's denial.
  private canApplyDepartment(user: User, department: Department): boolean {
    if (department === Department.EMPLOYEES || deniedDepartment(user, department)) return false;
    if (!roleAllowsWorkspace(user.role, department)) return false;
    if (isPropertyAccount(user.role) || user.role === Role.ADMIN ||
        String(user.role) === department || user.role === department + "_admin") return true;
    const grant = user.departmentPermissions?.[department] ??
      (department === Department.FINANCE ? user.departmentPermissions?.financial : undefined);
    return !!user.departments?.includes(department) || grant === true || grant === "manage" || grant === "view";
  }

  async eligibleDepartments(userId: string): Promise<Department[]> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: ["id", "role", "departments", "departmentPermissions", "providerProfile", "isActive", "nafathVerifiedAt"],
    });
    if (!user) throw new NotFoundException("User not found");
    return this.departmentsFor(user);
  }

  private departmentsFor(user: User): Department[] {
    if (user.isActive === false) return [];
    const profile = user.providerProfile;
    const activeProvider = profile && computeActivationState(profile, user) === "active" &&
      !providerLicenseExpired(profile);
    return Object.values(Department).filter(dept => {
      if (dept === Department.EMPLOYEES || this.canApplyDepartment(user, dept)) return true;
      if (!activeProvider || (dept !== Department.LEGAL && dept !== Department.MARKETING)) return false;
      if (profile.destination) return profile.destination === dept;
      if (profile.kind === "notary") return dept === Department.LEGAL;
      return !!profile.categories?.some(key => key === dept || key.startsWith(dept + "_"));
    });
  }

  private async validateDepartments(userId: string, keys: string[], packagePlan: boolean) {
    if (!keys.length) return;
    this.checkDepartments(keys, packagePlan, await this.eligibleDepartments(userId));
  }

  private checkDepartments(keys: string[], packagePlan: boolean, eligible: Department[]) {
    if (!keys.length) return;
    const compatible = (key: string) => eligible.includes(this.administrationToDepartment[key]);
    if (packagePlan ? !keys.some(compatible) : !keys.every(compatible)) {
      throw new BadRequestException("الإدارات المختارة غير متاحة لهذا الدور");
    }
  }

  private validateSubscriptionScope(subscription: Subscription) {
    const custom = subscription.selectedDepartments;
    return this.validateDepartments(
      subscription.userId,
      custom?.length ? custom : subscription.managementPackage?.administrations || [],
      !custom?.length,
    );
  }

  async create(
    userId: string,
    createSubscriptionDto: CreateSubscriptionDto,
    isAdmin = false,
  ): Promise<Subscription> {
    if (!isAdmin && !createSubscriptionDto.packageId) {
      throw new BadRequestException('Choose a ready-made subscription package');
    }
    if (!isAdmin && ![SubscriptionType.MONTHLY, SubscriptionType.YEARLY].includes(createSubscriptionDto.subscriptionType!)) {
      throw new BadRequestException('Choose a monthly or yearly package');
    }
    if (createSubscriptionDto.freePeriodDays != null && !isAdmin) {
      throw new ForbiddenException("Only an administrator can grant a free period");
    }
    // Validate property or unit exists if provided
    if (createSubscriptionDto.propertyId) {
      const property = await this.propertyRepository.findOne({
        where: { id: createSubscriptionDto.propertyId },
      });
      if (!property) {
        throw new NotFoundException("Property not found");
      }
    }

    if (createSubscriptionDto.unitId) {
      const unit = await this.unitRepository.findOne({
        where: { id: createSubscriptionDto.unitId },
      });
      if (!unit) {
        throw new NotFoundException("Unit not found");
      }
    }

    return this.subscriptionRepository.manager.transaction(manager =>
      this.createLocked(manager, userId, createSubscriptionDto, isAdmin),
    );
  }

  private async createLocked(
    manager: EntityManager, userId: string, createSubscriptionDto: CreateSubscriptionDto, isAdmin: boolean,
  ): Promise<Subscription> {
    // Serialize activation per customer, including retries from different tabs.
    const user = await manager.findOne(User, {
      where: { id: userId },
      lock: { mode: "pessimistic_write" },
      select: ["id", "role", "departments", "departmentPermissions", "providerProfile", "isActive", "nafathVerifiedAt"],
    });
    if (!user) throw new NotFoundException("User not found");
    if (user.isActive === false) throw new BadRequestException("Account is inactive");
    const grantDays = createSubscriptionDto.freePeriodDays;
    let amount: number;
    let selectedDepartments = Array.isArray(
      createSubscriptionDto.selectedDepartments,
    )
      ? createSubscriptionDto.selectedDepartments.filter(Boolean)
      : [];
    let employeeSeats = Number(createSubscriptionDto.employeeSeats || 0);
    let selectedPackage:
      | Awaited<ReturnType<ManagementPackageService["findOne"]>>
      | undefined;

    if (createSubscriptionDto.packageId) {
      selectedPackage = await this.managementPackageService.findOne(
        createSubscriptionDto.packageId, manager,
      );
      if (!isAdmin && !selectedPackage.isActive) throw new BadRequestException('This package is unavailable');
      selectedDepartments = [];
      employeeSeats = 0;

      amount = packageAmount(selectedPackage, createSubscriptionDto.subscriptionType);
    } else {
      if (
        selectedDepartments.length === 0 &&
        createSubscriptionDto.departmentSlug
      ) {
        selectedDepartments = [createSubscriptionDto.departmentSlug];
      }
      const hasEmployeeDepartment = selectedDepartments.some((department) =>
        this.employeeDepartmentKeys.has(department),
      );
      if (!hasEmployeeDepartment) {
        employeeSeats = 0;
      } else if (employeeSeats < 1) {
        throw new BadRequestException(
          "Employee seats are required for the employee department",
        );
      }

      const pricing = await this.getDepartmentPricing();
      const periodKey =
        createSubscriptionDto.subscriptionType === SubscriptionType.YEARLY
          ? "yearly"
          : "monthly";
      let basePrice = selectedDepartments.reduce((total, department) => {
        return (
          total +
          Number(pricing.departmentPrices?.[department]?.[periodKey] || 0)
        );
      }, 0);
      if (hasEmployeeDepartment) {
        const seatPrice =
          periodKey === "yearly"
            ? Number(pricing.employeeSeatYearlyPrice || 0)
            : Number(pricing.employeeSeatMonthlyPrice || 0);
        basePrice += employeeSeats * seatPrice;
      }
      if (!selectedDepartments.length) throw new BadRequestException("Choose a package or departments");
      amount = Math.round(basePrice * 100) / 100;
    }

    const keys = selectedPackage?.administrations ?? selectedDepartments;
    const eligible = this.departmentsFor(user);
    this.checkDepartments(keys, !!selectedPackage, eligible);
    const slug = createSubscriptionDto.departmentSlug;
    if (slug && selectedPackage) {
      const department = this.administrationToDepartment[slug];
      if (!eligible.includes(department) || (keys.length && !keys.some(key => this.administrationToDepartment[key] === department))) {
        throw new BadRequestException("Department is unavailable");
      }
    }
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException("Invalid subscription amount");
    }
    if (grantDays != null) amount = 0;
    if (amount === 0 && selectedPackage && !selectedPackage.isActive) {
      throw new BadRequestException("This package is unavailable");
    }
    const isFreeSubscription = amount === 0;
    const now = new Date();
    const startDate = isFreeSubscription ? now : new Date(createSubscriptionDto.startDate);
    const durationDays = grantDays ?? selectedPackage?.durationDays ?? null;
    const customMonths = isAdmin && createSubscriptionDto.subscriptionType === SubscriptionType.CUSTOM
      ? createSubscriptionDto.customPeriodMonths : undefined;
    const endDate = isAdmin && grantDays == null && createSubscriptionDto.endDate
      ? new Date(createSubscriptionDto.endDate)
      : subscriptionEnd(startDate, createSubscriptionDto.subscriptionType, customMonths, durationDays);
    if (endDate <= startDate) throw new BadRequestException("Invalid subscription end date");

    if (isFreeSubscription) {
      const active = await manager.find(Subscription, {
        where: this.activeWhere(userId, now).map(filter => ({
          ...filter, packageId: selectedPackage?.id ?? createSubscriptionDto.packageId ?? IsNull(),
        })),
      });
      const existing = active.find(sub => selectedPackage ||
        (sub.selectedDepartments.length === selectedDepartments.length &&
          selectedDepartments.every(key => sub.selectedDepartments.includes(key))));
      if (existing && isAdmin) {
        throw new BadRequestException("يوجد اشتراك نشط بالفعل. عدّل مدته من سجل الاشتراكات.");
      }
      if (existing) return existing;
    }

    const subscription = this.subscriptionRepository.create({
      userId,
      propertyId: createSubscriptionDto.propertyId,
      unitId: createSubscriptionDto.unitId,
      departmentSlug: createSubscriptionDto.departmentSlug,
      selectedDepartments,
      employeeSeats,
      packageId: createSubscriptionDto.packageId,
      managementPackage: selectedPackage,
      subscriptionType: createSubscriptionDto.subscriptionType,
      customPeriodMonths: customMonths,
      durationDays,
      amount,
      startDate,
      endDate,
      paymentMethod: isFreeSubscription ? undefined : createSubscriptionDto.paymentMethod,
      notes: createSubscriptionDto.notes,
      paymentReference: !isFreeSubscription && isAdmin ? createSubscriptionDto.paymentReference : undefined,
      status: isFreeSubscription
        ? SubscriptionStatus.ACTIVE
        : (isAdmin
            ? (createSubscriptionDto.status as SubscriptionStatus)
            : undefined) || SubscriptionStatus.PENDING,
      noExpiry: isAdmin && grantDays == null && Boolean(createSubscriptionDto.noExpiry),
    });

    const savedSubscription = await manager.save(Subscription, subscription);
    if (savedSubscription.status === SubscriptionStatus.ACTIVE) {
      await this.applyPackageDepartmentsToUser(savedSubscription, manager, user);
    }
    return savedSubscription;
  }

  async findAll(userId?: string): Promise<Subscription[]> {
    const query = this.subscriptionRepository
      .createQueryBuilder("subscription")
      .leftJoinAndSelect("subscription.user", "user")
      .leftJoinAndSelect("subscription.property", "property")
      .leftJoinAndSelect("subscription.unit", "unit")
      .leftJoinAndSelect("subscription.managementPackage", "managementPackage");

    if (userId) {
      query.where("subscription.userId = :userId", { userId });
    }

    return await query.orderBy("subscription.createdAt", "DESC").getMany();
  }

  async findOne(id: string): Promise<Subscription> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { id },
      relations: ["user", "property", "unit", "managementPackage"],
    });

    if (!subscription) {
      throw new NotFoundException("Subscription not found");
    }
    return subscription;
  }

  async findOneForUser(id: string, user: any): Promise<Subscription> {
    const subscription = await this.findOne(id);
    if (
      user?.role !== "admin" &&
      subscription.userId !== (user?.userId || user?.id)
    ) {
      throw new ForbiddenException(
        "You do not have permission to view this subscription",
      );
    }
    return subscription;
  }

  async findMySubscriptions(userId: string): Promise<Subscription[]> {
    return await this.subscriptionRepository.find({
      where: { userId },
      relations: ["property", "unit", "managementPackage"],
      order: { createdAt: "DESC" },
    });
  }

  private activeWhere(userId: string, now = new Date()) {
    const active = { userId, status: SubscriptionStatus.ACTIVE, startDate: LessThanOrEqual(now) };
    return [{ ...active, noExpiry: true }, { ...active, endDate: MoreThan(now) }];
  }

  async findActiveSubscriptions(userId: string): Promise<Subscription[]> {
    return await this.subscriptionRepository.find({
      where: this.activeWhere(userId),
      relations: ["property", "unit", "managementPackage"],
      order: { createdAt: "DESC" },
    });
  }

  async update(
    id: string,
    userId: string,
    updateSubscriptionDto: UpdateSubscriptionDto,
    isAdmin: boolean = false,
  ): Promise<Subscription> {
    const subscription = await this.findOne(id);

    if (!isAdmin && subscription.userId !== userId) {
      throw new ForbiddenException("You can only update your own subscription");
    }

    if (
      !isAdmin &&
      Object.keys(updateSubscriptionDto).some(
        (key) => !["notes", "autoRenew"].includes(key),
      )
    ) {
      throw new ForbiddenException(
        "Billing and access changes require an administrator",
      );
    }

    if (subscription.status === SubscriptionStatus.CANCELLED) {
      throw new BadRequestException("Cannot update a cancelled subscription");
    }

    const activating = updateSubscriptionDto.status === SubscriptionStatus.ACTIVE &&
      subscription.status !== SubscriptionStatus.ACTIVE;
    Object.assign(subscription, updateSubscriptionDto);
    const reapply = isAdmin && subscription.status === SubscriptionStatus.ACTIVE &&
      (activating || updateSubscriptionDto.selectedDepartments !== undefined || updateSubscriptionDto.userId !== undefined);
    if (reapply) await this.validateSubscriptionScope(subscription);
    const saved = await this.subscriptionRepository.save(subscription);
    if (reapply) await this.applyPackageDepartmentsToUser(saved);
    return saved;
  }

  async cancel(
    id: string,
    userId: string,
    cancelSubscriptionDto: CancelSubscriptionDto,
    isAdmin: boolean = false,
  ): Promise<Subscription> {
    const subscription = await this.findOne(id);

    if (!isAdmin && subscription.userId !== userId) {
      throw new ForbiddenException("You can only cancel your own subscription");
    }

    if (subscription.status === SubscriptionStatus.CANCELLED) {
      throw new BadRequestException("Subscription is already cancelled");
    }

    subscription.status = SubscriptionStatus.CANCELLED;
    subscription.cancelledAt = new Date();
    subscription.cancelledBy = userId;
    subscription.cancellationReason = cancelSubscriptionDto.cancellationReason;

    return await this.subscriptionRepository.save(subscription);
  }

  async activate(
    id: string,
    userId: string,
    paymentMethod?: PaymentMethod,
    isAdmin: boolean = false,
  ): Promise<Subscription> {
    const subscription = await this.findOne(id);

    if (!isAdmin && subscription.userId !== userId) {
      throw new ForbiddenException(
        "You can only activate your own subscription",
      );
    }

    if (subscription.status === SubscriptionStatus.ACTIVE) {
      throw new BadRequestException("Subscription is already active");
    }

    if (!isAdmin && Number(subscription.amount) === 0) {
      throw new BadRequestException("Select the available free package to activate it");
    }
    if (!isAdmin) {
      throw new BadRequestException(
        "Paid subscriptions must be confirmed by the payment gateway",
      );
    }

    await this.validateSubscriptionScope(subscription);
    subscription.status = SubscriptionStatus.ACTIVE;
    if (Number(subscription.amount) > 0) subscription.paidAt = new Date();
    if (paymentMethod && Number(subscription.amount) > 0) {
      subscription.paymentMethod = paymentMethod;
    }

    const savedSubscription =
      await this.subscriptionRepository.save(subscription);
    await this.applyPackageDepartmentsToUser(savedSubscription);
    return savedSubscription;
  }

  async activateVerifiedPayment(
    id: string,
    userId: string,
    orderId: string,
    paymentMethod: PaymentMethod,
    manager: EntityManager,
  ): Promise<Subscription> {
    const subscription = await manager.findOne(Subscription, {
      where: { id },
      relations: ["managementPackage"],
    });
    if (
      !subscription ||
      subscription.userId !== userId ||
      subscription.status !== SubscriptionStatus.PENDING ||
      !(Number(subscription.amount) > 0)
    ) {
      throw new BadRequestException("Subscription is not payable");
    }
    subscription.status = SubscriptionStatus.ACTIVE;
    subscription.paidAt = new Date();
    subscription.paymentMethod = paymentMethod;
    subscription.paymentReference = "geidea:" + orderId;
    const today = new Date();
    if (new Date(subscription.startDate) <= today) {
      subscription.startDate = today;
      if (!subscription.noExpiry) {
        subscription.endDate = subscriptionEnd(
          today, subscription.subscriptionType, subscription.customPeriodMonths, subscription.durationDays,
        );
      }
    }
    const saved = await manager.save(Subscription, subscription);
    await this.applyPackageDepartmentsToUser(saved, manager);
    return saved;
  }

  private async applyPackageDepartmentsToUser(
    subscription: Subscription,
    manager?: EntityManager,
    lockedUser?: User,
  ): Promise<void> {
    if (!subscription.userId) return;

    const user = lockedUser ?? (manager
      ? await manager.findOne(User, {
          where: { id: subscription.userId },
          lock: { mode: "pessimistic_write" },
        })
      : await this.userRepository.findOne({
          where: { id: subscription.userId },
        }));
    if (!user) return;

    const packageAdministrations = Array.isArray(
      subscription.managementPackage?.administrations,
    )
      ? subscription.managementPackage.administrations
      : [];
    const selectedDepartments =
      Array.isArray(subscription.selectedDepartments) &&
      subscription.selectedDepartments.length > 0
        ? subscription.selectedDepartments
        : packageAdministrations;

    const mappedDepartments = selectedDepartments
      .map(
        (administrationKey) =>
          this.administrationToDepartment[administrationKey],
      )
      .filter(dept => dept && this.canApplyDepartment(user, dept));

    if (mappedDepartments.length === 0) return;

    const currentDepartments = Array.isArray(user.departments)
      ? user.departments
      : [];
    user.departments = Array.from(
      new Set([...currentDepartments, ...mappedDepartments]),
    );

    const nextPermissions = { ...(user.departmentPermissions || {}) };
    for (const dept of mappedDepartments) {
      if (nextPermissions[dept] == null && !(dept === Department.FINANCE && nextPermissions.financial != null)) {
        nextPermissions[dept] = true;
      }
    }
    user.departmentPermissions = nextPermissions;

    if (manager) await manager.save(User, user);
    else await this.userRepository.save(user);
  }

  async checkExpiredSubscriptions(): Promise<void> {
    const now = new Date();

    const expiredSubscriptions = await this.subscriptionRepository
      .createQueryBuilder("subscription")
      .where("subscription.status = :status", {
        status: SubscriptionStatus.ACTIVE,
      })
      .andWhere("subscription.endDate <= :now", { now })
      .andWhere("subscription.noExpiry = false")
      .getMany();

    for (const subscription of expiredSubscriptions) {
      subscription.status = SubscriptionStatus.EXPIRED;
      await this.subscriptionRepository.save(subscription);
    }
  }

  async getSubscriptionsByProperty(
    propertyId: string,
    user?: any,
  ): Promise<Subscription[]> {
    const subscriptions = await this.subscriptionRepository.find({
      where: { propertyId },
      relations: ["user", "unit"],
      order: { createdAt: "DESC" },
    });
    return user?.role === "admin"
      ? subscriptions
      : subscriptions.filter((s) => s.userId === (user?.userId || user?.id));
  }

  async getSubscriptionsByUnit(
    unitId: string,
    user?: any,
  ): Promise<Subscription[]> {
    const subscriptions = await this.subscriptionRepository.find({
      where: { unitId },
      relations: ["user", "property"],
      order: { createdAt: "DESC" },
    });
    return user?.role === "admin"
      ? subscriptions
      : subscriptions.filter((s) => s.userId === (user?.userId || user?.id));
  }

  async hardDelete(id: string, isAdmin: boolean = false): Promise<void> {
    if (!isAdmin) {
      throw new ForbiddenException(
        "Only admins can permanently delete subscriptions",
      );
    }
    const result = await this.subscriptionRepository.delete(id);
    if (!result.affected) {
      throw new NotFoundException("Subscription not found");
    }
  }

  async getSubscriptionStatus(
    userId: string,
  ): Promise<{
    active: boolean;
    daysLeft: number;
    noExpiry: boolean;
    subscription?: Subscription;
    hasFreeTrial?: boolean;
  }> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    if (user.role === "admin" || user.role === "user") {
      return { active: true, daysLeft: 9999, noExpiry: true };
    }

    if (user.hasFreeTrial) {
      return { active: true, daysLeft: 0, noExpiry: false, hasFreeTrial: true };
    }

    // Find the root admin/manager if this is an employee
    let targetUserId = userId;
    if (user.role === "employee" && user.parentId) {
      // Find the root of the tree
      let current = user;
      const seen = new Set([user.id]);
      while (current.role === "employee" && current.parentId) {
        if (seen.has(current.parentId)) break; // Prevent cycles
        const parent = await this.userRepository.findOne({
          where: { id: current.parentId },
        });
        if (!parent) break;
        current = parent;
        seen.add(current.id);
      }
      targetUserId = current.id;
    }

    const subscription = await this.subscriptionRepository.findOne({
      where: this.activeWhere(targetUserId),
      order: { noExpiry: "DESC", endDate: "DESC" },
    });

    if (!subscription) {
      // Check if there are any subscriptions at all (maybe expired)
      const lastSub = await this.subscriptionRepository.findOne({
        where: { userId: targetUserId },
        order: { endDate: "DESC" },
      });

      return {
        active: false,
        daysLeft: 0,
        noExpiry: false,
        subscription: lastSub ?? undefined,
      };
    }

    if (subscription.noExpiry) {
      return { active: true, daysLeft: 9999, noExpiry: true, subscription };
    }

    const now = new Date();
    const end = new Date(subscription.endDate);
    const diffTime = end.getTime() - now.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    return {
      active: diffDays > 0,
      daysLeft: Math.max(0, diffDays),
      noExpiry: false,
      subscription,
    };
  }
}
