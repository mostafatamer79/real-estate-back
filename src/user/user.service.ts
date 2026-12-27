import { loginOtp, signupOtp } from "./login-otp";
import { deniedDepartment, isServiceCustomer, roleAllowsWorkspace } from "../service/department-access";
import { MyEmployeeDto } from "./my-employee.dto";
import {
  Notification,
  NotificationType,
} from "../notification/notification.entity";
import {
  ConflictException,
  Injectable,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { Repository } from "typeorm";
import {
  Department,
  OnboardingStatus,
  Role,
  User,
  VerifyStatus,
} from "./user-entity";
import {
  CreateUserDto,
  LicenseApplicationDto,
  UpdateUserDto,
} from "./create-user-dto";
import { PasswordService } from "../password/password.service";
import { InjectRepository } from "@nestjs/typeorm";
import { Offer } from "../offer/offer-entity";
import {
  ServiceRequest,
  TargetDepartment,
} from "../service/service-request.entity";
import { Activity } from "../common/entities/activity.entity";
import { Booking } from "../booking/entities/booking.entity";
import { Order } from "../order/entities/order.entity";
import { ChatRoom, Message } from "../chat/message.entity";
import { Invoice } from "../financial/entities/invoice.entity";
import { Commission } from "../commission/commission.entity";
import { Document } from "../document/document.entity";
import {
  Subscription,
  SubscriptionStatus,
} from "../subscription/subscription.entity";

// Fixed roles have the same scope whether assigned by an admin, a license
// review or a profile change. Never carry unrelated grants into a new role.
function normalizeRoleDepartments(user: User) {
  const fixed = isServiceCustomer(user.role) ||
    [Role.LEGAL, Role.LEGAL_ADMIN, Role.MARKETING, Role.MARKETING_ADMIN].includes(user.role);
  if (!fixed) return;
  user.departmentPermissions = Object.fromEntries(
    Object.entries(user.departmentPermissions || {}).filter(([key]) =>
      roleAllowsWorkspace(user.role, key === "financial" ? "finance" : key)),
  );
  user.departments = Object.values(Department).filter(dept =>
    roleAllowsWorkspace(user.role, dept) && !deniedDepartment(user, dept));
}

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Offer)
    private readonly offerRepository: Repository<Offer>,
    @InjectRepository(ServiceRequest)
    private readonly serviceRequestRepository: Repository<ServiceRequest>,
    @InjectRepository(Activity)
    private readonly activityRepository: Repository<Activity>,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(ChatRoom)
    private readonly chatRoomRepository: Repository<ChatRoom>,
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Invoice)
    private readonly invoiceRepository: Repository<Invoice>,
    @InjectRepository(Commission)
    private readonly commissionRepository: Repository<Commission>,
    @InjectRepository(Document)
    private readonly documentRepository: Repository<Document>,
    @InjectRepository(Subscription)
    private readonly subscriptionRepository: Repository<Subscription>,
    private readonly passwordService: PasswordService,
  ) {}

  private readonly targetDepartmentMap: Partial<
    Record<Department, TargetDepartment>
  > = {
    [Department.PROPERTIES]: TargetDepartment.REAL_ESTATE,
    [Department.OFFERS]: TargetDepartment.REAL_ESTATE,
    [Department.ORDERS]: TargetDepartment.REAL_ESTATE,
    [Department.MARKETING]: TargetDepartment.MARKETING,
    [Department.LEGAL]: TargetDepartment.LEGAL,
    [Department.FINANCE]: TargetDepartment.FINANCE,
    [Department.EMPLOYEES]: TargetDepartment.EMPLOYEES,
  };

  private normalizeEmail(email?: string | null): string | undefined {
    return email?.trim().toLowerCase();
  }

  private subscriptionIncludesEmployees(subscription: Subscription): boolean {
    const selectedDepartments = Array.isArray(subscription.selectedDepartments)
      ? subscription.selectedDepartments
      : [];
    const packageAdministrations = Array.isArray(
      subscription.managementPackage?.administrations,
    )
      ? subscription.managementPackage.administrations
      : [];
    return [...selectedDepartments, ...packageAdministrations].some(
      (department) =>
        department === "admin.dept.hr" || department === Department.EMPLOYEES,
    );
  }

  private async getActiveEmployeeSeatInfo(
    userId: string,
  ): Promise<{ activeSubscriptions: number; seatLimit: number }> {
    const now = new Date();
    const subscriptions = await this.subscriptionRepository.find({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      relations: ["managementPackage"],
    });

    const activeSubscriptions = subscriptions.filter(
      (subscription) =>
        subscription.noExpiry || new Date(subscription.endDate) >= now,
    );
    const seatLimit = activeSubscriptions
      .filter((subscription) =>
        this.subscriptionIncludesEmployees(subscription),
      )
      .reduce(
        (total, subscription) =>
          total + Number(subscription.employeeSeats || 0),
        0,
      );

    return { activeSubscriptions: activeSubscriptions.length, seatLimit };
  }

  async myEmployees(parentId: string) {
    if (!parentId) throw new BadRequestException("Missing account");
    const employees = await this.userRepository.find({
      where: { parentId, role: Role.EMPLOYEE },
      select: ["id", "firstName", "lastName", "phone", "email", "role", "lastSeen"],
      order: { createAt: "DESC" },
    });
    return employees.map(employee => ({
      ...employee,
      isOnline: !!employee.lastSeen && Date.now() - new Date(employee.lastSeen).getTime() < 300000,
    }));
  }

  async createMyEmployee(parentId: string, input: MyEmployeeDto) {
    if (!parentId) throw new BadRequestException("Missing account");
    const employee = await this.createUser({
      parentId,
      role: Role.EMPLOYEE,
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      phone: input.phone,
      nationalId: input.nationalId,
      financialAgreementType: input.financialAgreementType,
      financialAgreementValue: input.financialAgreementValue,
      departments: [],
      departmentPermissions: {},
    });
    return { id: employee.id };
  }

  public async findAll(): Promise<any[]> {
    const users = await this.userRepository.find({
      order: { createAt: "DESC" },
    });
    return users.map((user) => {
      const isOnline = user.lastSeen
        ? new Date().getTime() - new Date(user.lastSeen).getTime() <
          5 * 60 * 1000
        : false;
      return { ...user, isOnline };
    });
  }

  public async findOneByPhone(phone: string): Promise<User | null> {
    const user = await this.userRepository.findOne({ where: { phone } });
    if (!user) {
      return null;
    }
    return user;
  }
  public async findOneByEmail(email: string): Promise<User | null> {
    const normalizedEmail = this.normalizeEmail(email);
    const user = await this.userRepository.findOne({
      where: { email: normalizedEmail },
    });
    if (!user) {
      return null;
    }
    return user;
  }
  public async findOneByNationalId(nationalId: string): Promise<User | null> {
    return await this.userRepository.findOne({ where: { nationalId } });
  }

  public async renewLoginOtp(user: User, code: string, expireOtp: Date) {
    const otp = loginOtp(user, code);
    const where = user.isActive
      ? { id: user.id, isActive: true }
      : { id: user.id, isActive: false, otp: user.otp! };
    const result = await this.userRepository.update(where, { otp, expireOtp });
    if (result.affected !== 1) throw new ConflictException("Login challenge changed");
    return Object.assign(user, { otp, expireOtp });
  }

  public async consumeLoginOtp(user: User): Promise<boolean> {
    if (!user.otp || !user.expireOtp) return false;
    const result = await this.userRepository.update(
      { id: user.id, isActive: user.isActive, otp: user.otp, expireOtp: user.expireOtp },
      { otp: null, expireOtp: null, isActive: true },
    );
    return result.affected === 1;
  }

  public async createUserByemail(
    createUserDto: CreateUserDto,
    otp: string,
  ): Promise<User> {
    const normalizedEmail = this.normalizeEmail(createUserDto.email);
    if (!normalizedEmail) {
      throw new BadRequestException("User must have email");
    }
    createUserDto.email = normalizedEmail;
    const existingUser = await this.findOneByEmail(createUserDto.email);

    if (existingUser) {
      return this.renewLoginOtp(existingUser, otp, createUserDto.expiredOtp);
    }

    const newUser = this.userRepository.create({
      ...createUserDto,
      nafathVerifiedAt: null,
      providerProfile: null,
      expireOtp: createUserDto.expiredOtp,
      otp: signupOtp(otp),
    });

    return await this.userRepository.save(newUser);
  }

  public async createUser(createUserDto: Omit<CreateUserDto, "expiredOtp" | "email"> & { email?: string }): Promise<User> {
    if (
      createUserDto.hasFreeTrial !== undefined &&
      typeof createUserDto.hasFreeTrial !== "boolean"
    ) {
      throw new BadRequestException("hasFreeTrial must be a boolean");
    }
    if (!createUserDto.phone && !createUserDto.email) {
      throw new BadRequestException("User must have phone or email");
    }
    // Check if user exists by phone or email
    if (createUserDto.phone) {
      const existingUser = await this.findOneByPhone(createUserDto.phone);
      if (existingUser) {
        throw new ConflictException("User with this phone already exists");
      }
    }

    if (createUserDto.email) {
      const normalizedEmail = this.normalizeEmail(createUserDto.email);
      if (!normalizedEmail) {
        throw new BadRequestException("User must have email");
      }
      createUserDto.email = normalizedEmail;
      const existingUser = await this.findOneByEmail(createUserDto.email);
      if (existingUser) {
        throw new ConflictException("البريد الإلكتروني مستخدم مسبقاً");
      }
    }

    // If creating an employee under a manager, the employee's departments/permissions
    // must be a subset of the manager's allowed departments.
    if (createUserDto.role === Role.EMPLOYEE && createUserDto.parentId) {
      const parent = await this.userRepository.findOne({
        where: { id: createUserDto.parentId } as any,
      });
      if (!parent) {
        throw new BadRequestException("Manager not found");
      }
      const { activeSubscriptions, seatLimit } =
        await this.getActiveEmployeeSeatInfo(parent.id);
      if (activeSubscriptions > 0 && seatLimit <= 0) {
        throw new BadRequestException(
          "Employee department subscription is required before creating employees",
        );
      }
      if (seatLimit > 0) {
        const currentEmployees = await this.userRepository.count({
          where: { parentId: parent.id, role: Role.EMPLOYEE } as any,
        });
        if (currentEmployees >= seatLimit) {
          throw new BadRequestException(
            `Employee limit reached (${currentEmployees}/${seatLimit})`,
          );
        }
      }
      const parentDepts = new Set(
        (Array.isArray(parent.departments) ? parent.departments : []) as any[],
      );
      const parentPerms = parent.departmentPermissions || {};
      const allowedDept = (k: string) =>
        parentDepts.has(k as any) ||
        (parentPerms[k] && parentPerms[k] !== "none");

      if (
        createUserDto.departmentPermissions &&
        typeof createUserDto.departmentPermissions === "object"
      ) {
        const nextPerms: any = {};
        Object.entries(createUserDto.departmentPermissions).forEach(
          ([k, v]) => {
            if (!allowedDept(k)) {
              nextPerms[k] = "none";
              return;
            }
            nextPerms[k] = v;
          },
        );
        createUserDto.departmentPermissions = nextPerms;
      }

      if (
        Array.isArray(createUserDto.departments) &&
        createUserDto.departments.length > 0
      ) {
        createUserDto.departments = createUserDto.departments.filter((d: any) =>
          allowedDept(String(d)),
        );
      }
    }

    let departments: Department[] = createUserDto.departments || [];

    // Derive departments from departmentPermissions if not explicitly provided
    if (departments.length === 0 && createUserDto.departmentPermissions) {
      const deptMap: Record<string, Department> = {
        marketing: Department.MARKETING,
        properties: Department.PROPERTIES,
        offers: Department.OFFERS,
        orders: Department.ORDERS,
        financial: Department.FINANCE,
        finance: Department.FINANCE,
        legal: Department.LEGAL,
        employees: Department.EMPLOYEES,
      };
      departments = Object.entries(createUserDto.departmentPermissions)
        .filter(([key, value]) => value !== "none" && value !== false)
        .map(([key]) => deptMap[key])
        .filter(Boolean); // Remove any undefined mappings
    }

    if (departments.length === 0) {
      departments =
        createUserDto.role === Role.MARKETING
          ? [Department.MARKETING]
          : createUserDto.role === Role.LEGAL
            ? [Department.LEGAL]
            : createUserDto.role === Role.FINANCE
              ? [Department.FINANCE]
              : [];
    }

    if (createUserDto.role === Role.EMPLOYEE && departments.length === 0) {
      // It's acceptable for an employee to have 0 departments (they only see Dashboard)
      // We just ensure they don't crash the system
    }

    const newUser = this.userRepository.create({
      ...createUserDto,
      // Only the signed Nafath callback may establish identity proof.
      nafathVerifiedAt: null,
      providerProfile: null,
      isActive: true, // Auto-activate when created by admin
      isVerified: true, // Auto-verify when created by admin
      createAt: new Date(),
      updateAt: new Date(),
      parentId: createUserDto.parentId,
      departments,
    });
    normalizeRoleDepartments(newUser);
    return await this.userRepository.save(newUser);
  }
  public async findOne(id: string): Promise<User | null> {
    const user = await this.userRepository.findOne({ where: { id } });
    if (!user) {
      return null;
    }
    return user;
  }

  public async getAdminUserDetails(userId: string): Promise<User> {
    const user = await this.findOne(userId);
    if (!user) {
      throw new NotFoundException("User not found");
    }
    return user;
  }

  public async getAdminUserOverview(userId: string): Promise<any> {
    const user = await this.getAdminUserDetails(userId);
    const userDepartments = Array.isArray(user.departments)
      ? user.departments
      : [];
    const targetDepartments = userDepartments
      .map((dept) => this.targetDepartmentMap[dept])
      .filter(Boolean) as TargetDepartment[];

    const [
      offers,
      serviceRequests,
      departmentRequests,
      activities,
      bookings,
      orders,
      chatRooms,
      invoices,
      commissions,
      documents,
    ] = await Promise.all([
      this.offerRepository.find({
        where: { userId },
        order: { createdAt: "DESC" },
        take: 20,
      }),
      this.serviceRequestRepository.find({
        where: { userId },
        order: { createdAt: "DESC" },
        take: 20,
      }),
      targetDepartments.length
        ? this.serviceRequestRepository
            .createQueryBuilder("request")
            .where("request.targetDepartment IN (:...targetDepartments)", {
              targetDepartments,
            })
            .orderBy("request.createdAt", "DESC")
            .take(20)
            .getMany()
        : Promise.resolve([]),
      this.activityRepository.find({
        where: { userId },
        order: { createdAt: "DESC" },
        take: 30,
      }),
      this.bookingRepository
        .createQueryBuilder("booking")
        .leftJoinAndSelect("booking.offer", "offer")
        .where("booking.userId = :userId OR booking.agentId = :userId", {
          userId,
        })
        .orderBy("booking.createdAt", "DESC")
        .take(20)
        .getMany(),
      this.orderRepository.find({
        where: { user: { id: userId } as any },
        order: { createdAt: "DESC" },
        take: 20,
      }),
      this.chatRoomRepository
        .createQueryBuilder("room")
        .leftJoinAndSelect("room.participants", "participant")
        .where("participant.id = :userId", { userId })
        .orderBy("room.createdAt", "DESC")
        .take(20)
        .getMany(),
      this.invoiceRepository.find({
        where: { userId },
        order: { createdAt: "DESC" },
        take: 20,
      }),
      this.commissionRepository.find({
        where: { creatorId: userId },
        order: { createdAt: "DESC" },
        take: 20,
      }),
      this.documentRepository.find({
        where: [{ recipientId: userId }, { uploadedById: userId }],
        order: { createdAt: "DESC" },
        take: 30,
      }),
    ]);

    const roomIds = chatRooms.map((room) => room.id);
    const roomMessages = roomIds.length
      ? await this.messageRepository
          .createQueryBuilder("message")
          .leftJoinAndSelect("message.sender", "sender")
          .leftJoinAndSelect("message.room", "room")
          .where("room.id IN (:...roomIds)", { roomIds })
          .orderBy("message.createdAt", "DESC")
          .getMany()
      : [];

    const messagesByRoom = roomMessages.reduce<Record<string, any[]>>(
      (acc, message) => {
        const roomId = message.room?.id;
        if (!roomId) return acc;
        if (!acc[roomId]) acc[roomId] = [];
        if (acc[roomId].length < 10) {
          acc[roomId].push({
            id: message.id,
            content: message.content,
            createdAt: message.createdAt,
            isRead: message.isRead,
            sender: message.sender
              ? {
                  id: message.sender.id,
                  firstName: message.sender.firstName,
                  lastName: message.sender.lastName,
                  email: message.sender.email,
                }
              : null,
          });
        }
        return acc;
      },
      {},
    );

    const chats = chatRooms.map((room) => ({
      id: room.id,
      name: room.name,
      description: room.description,
      createdAt: room.createdAt,
      offerId: room.offerId,
      orderId: room.orderId,
      disputeId: room.disputeId,
      serviceRequestId: room.serviceRequestId,
      participants: Array.isArray(room.participants)
        ? room.participants.map((participant) => ({
            id: participant.id,
            firstName: participant.firstName,
            lastName: participant.lastName,
            email: participant.email,
            phone: participant.phone,
          }))
        : [],
      recentMessages: messagesByRoom[room.id] || [],
    }));

    return {
      user,
      stats: {
        offers: offers.length,
        serviceRequests: serviceRequests.length,
        departmentRequests: departmentRequests.length,
        chats: chats.length,
        bookings: bookings.length,
        orders: orders.length,
        activities: activities.length,
        invoices: invoices.length,
        commissions: commissions.length,
        documents: documents.length,
      },
      offers,
      serviceRequests,
      departmentRequests,
      chats,
      activities,
      bookings,
      orders,
      invoices,
      commissions,
      documents,
    };
  }

  public async updateUser(user: User): Promise<User> {
    return await this.userRepository.save(user);
  }

  public async updateUserDetails(
    userId: string,
    updateUserDto: UpdateUserDto,
  ): Promise<User> {
    if (
      updateUserDto.hasFreeTrial !== undefined &&
      typeof updateUserDto.hasFreeTrial !== "boolean"
    ) {
      throw new BadRequestException("hasFreeTrial must be a boolean");
    }
    const user = await this.findOne(userId);

    if (!user) {
      throw new NotFoundException("auth.user_not_found");
    }

    if (updateUserDto.role === Role.ADMIN && user.role !== Role.ADMIN) {
      throw new BadRequestException("Cannot set role to admin");
    }

    if (
      updateUserDto.role &&
      updateUserDto.role !== user.role &&
      [Role.AGENT, Role.BROKER].includes(updateUserDto.role) &&
      user.agentVerificationStatus !== VerifyStatus.VERIFIED
    ) {
      throw new BadRequestException(
        "Submit a license application and wait for approval before selecting an agent or broker role",
      );
    }

    if (
      user.nafathVerifiedAt &&
      updateUserDto.nationalId !== undefined &&
      updateUserDto.nationalId !== user.nationalId
    ) {
      throw new BadRequestException(
        "An identity verified through Nafath cannot be edited",
      );
    }

    const brokerType = updateUserDto.brokerType ?? user.brokerType;
    const registration = updateUserDto.commercialRegistrationNumber === undefined
      ? user.commercialRegistrationNumber
      : updateUserDto.commercialRegistrationNumber;
    if (brokerType === "office" &&
        (updateUserDto.brokerType !== undefined || updateUserDto.commercialRegistrationNumber !== undefined) &&
        !registration?.trim()) {
      throw new BadRequestException("Company brokers require a commercial registration number");
    }

    // Resubmitting unchanged profile data must not revoke a reviewed license.
    const evidenceChanged = [
      "falLicenseNumber",
      "agentLicenseNumber",
      "licenseDocument",
      "falLicenseExpiry",
      "licenseIssueDate",
      "commercialRegistrationNumber",
      "brokerType",
    ].some((key) => {
      if (updateUserDto[key] === undefined) return false;
      if (key === "brokerType" && !user.brokerType && updateUserDto.brokerType === "individual") return false;
      const oldValue =
        user[key] instanceof Date
          ? user[key].toISOString().slice(0, 10)
          : String(user[key] || "");
      const newValue =
        updateUserDto[key] instanceof Date
          ? updateUserDto[key].toISOString().slice(0, 10)
          : String(updateUserDto[key] || "");
      return oldValue !== newValue;
    });
    if (evidenceChanged) user.agentVerificationStatus = VerifyStatus.PENDING;

    // Accept the old admin field from cached clients, but keep FAL verification
    // separate from Nafath identity verification.
    if (updateUserDto.licenseVerificationStatus) {
      updateUserDto.agentVerificationStatus =
        updateUserDto.licenseVerificationStatus;
    }

    const roleChanged = updateUserDto.role && updateUserDto.role !== user.role;
    if (roleChanged) {
      user.departments = [];
      user.departmentPermissions = {};
    }
    Object.assign(user, updateUserDto);
    if (typeof updateUserDto.isActive === "boolean") {
      user.isActive = updateUserDto.isActive;
      if (!user.isActive) {
        user.otp = null;
        user.expireOtp = null;
      }
    }
    if (!user.phone && !user.email) {
      throw new BadRequestException("User must have phone or email");
    }
    if (updateUserDto.role === Role.MARKETING)
      user.departments = [Department.MARKETING];
    if (updateUserDto.role === Role.LEGAL)
      user.departments = [Department.LEGAL];
    if (updateUserDto.role === Role.FINANCE)
      user.departments = [Department.FINANCE];

    // Derive departments from departmentPermissions if it's an employee
    if (updateUserDto.departmentPermissions) {
      // Employees are constrained by their manager's allowed departments.
      if (user.role === Role.EMPLOYEE && user.parentId) {
        const parent = await this.userRepository.findOne({
          where: { id: user.parentId } as any,
        });
        if (parent) {
          const parentDepts = new Set(
            (Array.isArray(parent.departments)
              ? parent.departments
              : []) as any[],
          );
          const parentPerms = parent.departmentPermissions || {};
          const allowedDept = (k: string) =>
            parentDepts.has(k as any) ||
            (parentPerms[k] && parentPerms[k] !== "none");
          const nextPerms: any = {};
          Object.entries(updateUserDto.departmentPermissions).forEach(
            ([k, v]) => {
              if (!allowedDept(k)) {
                nextPerms[k] = "none";
                return;
              }
              nextPerms[k] = v;
            },
          );
          updateUserDto.departmentPermissions = nextPerms;
          user.departmentPermissions = nextPerms;
        }
      }

      const deptMap: Record<string, Department> = {
        marketing: Department.MARKETING,
        properties: Department.PROPERTIES,
        offers: Department.OFFERS,
        orders: Department.ORDERS,
        financial: Department.FINANCE,
        finance: Department.FINANCE,
        legal: Department.LEGAL,
        employees: Department.EMPLOYEES,
      };
      const derivedDepts = Object.entries(updateUserDto.departmentPermissions)
        .filter(([key, value]) => value !== "none" && value !== false)
        .map(([key]) => deptMap[key])
        .filter(Boolean);

      user.departments = derivedDepts;
    }

    if (roleChanged || updateUserDto.departments || updateUserDto.departmentPermissions) {
      normalizeRoleDepartments(user);
    }

    return await this.userRepository.save(user);
  }

  public async submitLicenseApplication(
    userId: string,
    application: LicenseApplicationDto,
  ): Promise<User> {
    const user = await this.findOne(userId);
    if (!user) {
      throw new NotFoundException("auth.user_not_found");
    }

    if (![Role.AGENT, Role.BROKER].includes(application.requestedRole)) {
      throw new BadRequestException(
        "Only agent and broker license applications are supported",
      );
    }

    if (user.brokerType === "office" && !user.commercialRegistrationNumber?.trim()) {
      throw new BadRequestException("Company brokers require a commercial registration number");
    }
    const licenseNumber =
      application.falLicenseNumber?.trim() ||
      application.agentLicenseNumber?.trim();
    if (!licenseNumber) {
      throw new BadRequestException(
        "A license number is required to submit an application",
      );
    }

    // Do not change `role` here. Agent and broker roles grant additional
    // access, so the existing low-privilege role remains in force until
    // an administrator completes the review.
    user.requestedRole = application.requestedRole;
    user.falLicenseNumber = licenseNumber;
    user.agentLicenseNumber = licenseNumber;
    user.agentVerificationStatus = VerifyStatus.PENDING;

    return await this.userRepository.save(user);
  }

  public async getUserProfile(userId: string): Promise<User> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      // Select all relevant fields including new ones
      select: [
        "id",
        "firstName",
        "lastName",
        "email",
        "phone",
        "role",
        "roleOtherDescription",
        "isVerified",
        "nafathVerifiedAt",
        "isActive",
        "hasFreeTrial",
        "falLicenseNumber",
        "falLicenseExpiry",
        "lawLicenseNumber",
        "commercialRegistrationNumber",
        "agentLicenseNumber",
        "agentVerificationStatus",
        "requestedRole",
        "licenseDocument",
        "address",
        "city",
        "country",
        "profileImage",
        "createAt",
        "nationalId",
        "licenseIssueDate",
        "brokerType",
        "contracts",
        "financialAgreementType",
        "financialAgreementValue",
        "departmentPermissions",
        "departments",
        "onboardingStatus",
      ],
    });

    if (!user) {
      throw new NotFoundException("auth.user_not_found");
    }

    // Update lastSeen asynchronously to avoid blocking the response
    this.userRepository
      .update(userId, { lastSeen: new Date() })
      .catch((err) => console.error("Failed to update lastSeen", err));

    return user;
  }

  public async findByDepartment(department: Department): Promise<User[]> {
    // Since departments is simple-json (stored as string), we search for the department in the JSON string
    return await this.userRepository
      .createQueryBuilder("user")
      .where("user.departments LIKE :dept", { dept: `%${department}%` })
      .getMany();
  }

  public async reviewLicenseApplication(
    userId: string,
    status: VerifyStatus,
    reviewNote?: string,
  ): Promise<User> {
    const user = await this.findOne(userId);

    if (!user) {
      throw new NotFoundException("User not found");
    }

    const professionalRole = user.requestedRole || user.role;
    if (![Role.AGENT, Role.BROKER].includes(professionalRole)) {
      throw new BadRequestException(
        "This user has no pending professional role application",
      );
    }

    if (status === VerifyStatus.VERIFIED && user.brokerType === "office" &&
        !user.commercialRegistrationNumber?.trim()) {
      throw new BadRequestException("Company brokers require a commercial registration number");
    }
    if (
      status === VerifyStatus.VERIFIED &&
      (!user.licenseDocument ||
        !(user.falLicenseNumber?.trim() || user.agentLicenseNumber?.trim()))
    ) {
      throw new BadRequestException(
        "A license number and document are required for approval",
      );
    }
    const reason =
      typeof reviewNote === "string" ? reviewNote.trim().slice(0, 2000) : "";
    if (status === VerifyStatus.REJECTED && !reason) {
      throw new BadRequestException(
        "Enter a reason for rejecting this license",
      );
    }
    user.agentVerificationStatus = status;
    if (status === VerifyStatus.VERIFIED && user.requestedRole) {
      // A single save writes both fields together, preventing a verified
      // application from being left with the old low-privilege role.
      user.role = user.requestedRole;
      normalizeRoleDepartments(user);
      user.requestedRole = null;
    }

    return this.userRepository.manager.transaction(async (manager) => {
      const saved = await manager.save(User, user);
      await manager.save(Notification, {
        userId,
        type: NotificationType.SYSTEM,
        title: "مراجعة الترخيص",
        message:
          reason ||
          (status === VerifyStatus.VERIFIED
            ? "تم اعتماد رخصتك."
            : "تم تعليق تنفيذ الخدمات بسبب عدم اعتماد الرخصة. يمكنك التصفح وتحديث بياناتك وإعادة إرسال المستندات للمراجعة."),
        data: { licenseStatus: status },
      });
      return saved;
    });
  }

  // Compatibility for callers that only update the status. New review flows
  // should use `reviewLicenseApplication`, which also promotes the role.
  public async updateVerificationStatus(
    userId: string,
    status: VerifyStatus,
  ): Promise<User> {
    return this.reviewLicenseApplication(userId, status);
  }

  public async remove(userId: string): Promise<void> {
    const user = await this.findOne(userId);
    if (!user) {
      throw new NotFoundException("User not found");
    }
    await this.userRepository.remove(user);
  }

  public async updateRole(userId: string, role: Role): Promise<User> {
    return this.updateUserDetails(userId, { role });
  }

  public async updateOnboardingStatus(
    userId: string,
    status: OnboardingStatus,
  ): Promise<{ onboardingStatus: OnboardingStatus }> {
    const user = await this.findOne(userId);
    if (!user) {
      throw new NotFoundException("auth.user_not_found");
    }
    user.onboardingStatus = status;
    user.updateAt = new Date();
    await this.userRepository.save(user);
    return { onboardingStatus: status };
  }
}
