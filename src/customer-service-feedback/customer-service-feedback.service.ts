import { BadRequestException, ConflictException, Logger, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  CustomerServiceFeedback,
  CustomerServiceFeedbackStatus, CustomerServiceFeedbackType,
} from './entities/customer-service-feedback.entity';
import { CreateCustomerServiceFeedbackDto } from './dto/create-customer-service-feedback.dto';
import { UpdateComplaintPolicyDto } from './dto/update-complaint-policy.dto';
import { UpdateCustomerServiceFeedbackDto } from './dto/update-customer-service-feedback.dto';
import { Role, User } from '../user/user-entity';
import { MailService } from '../mail/mail.service';
import { NotificationService } from '../notification/notification.service';
import { NotificationGateway } from '../notification/notification.gateway';
import { NotificationType } from '../notification/notification.entity';

@Injectable()
export class CustomerServiceFeedbackService {
  constructor(
    @InjectRepository(CustomerServiceFeedback)
    private readonly repo: Repository<CustomerServiceFeedback>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly mailService: MailService,
    private readonly notificationService: NotificationService,
    private readonly notificationGateway: NotificationGateway,
  ) {}

  private async notifyUser(userId: string | null | undefined, title: string, message: string, data: Record<string, any>) {
    if (!userId) return;
    const notification = await this.notificationService.create(userId, NotificationType.SYSTEM, title, message, data);
    await this.notificationGateway.sendNotificationToUser(userId, notification);
  }

  private async notifyAdmins(title: string, message: string, data: Record<string, any>) {
    const admins = await this.userRepo.find({
      where: { role: Role.ADMIN } as any,
      select: ['id'] as any,
    });

    await Promise.all(
      admins.map(async (admin) => {
        const notification = await this.notificationService.create(admin.id, NotificationType.SYSTEM, title, message, data);
        await this.notificationGateway.sendNotificationToUser(admin.id, notification);
      }),
    );
  }

  private async findTicketUser(item: CustomerServiceFeedback): Promise<User | null> {
    if (item.userId) {
      const user = await this.userRepo.findOne({ where: { id: item.userId } });
      if (user) return user;
    }
    if (item.email) {
      const user = await this.userRepo.findOne({ where: { email: item.email.toLowerCase() } });
      if (user) return user;
    }
    if (item.phoneNumber) {
      return this.userRepo.findOne({ where: { phone: item.phoneNumber } });
    }
    return null;
  }

  async getComplaintPolicy(): Promise<UpdateComplaintPolicyDto> {
    const [policy] = await this.repo.query<UpdateComplaintPolicyDto[]>(
      'SELECT "procedureAr", "procedureEn", "timeframeAr", "timeframeEn" FROM complaint_policy WHERE singleton',
    );
    if (!policy) throw new NotFoundException('Complaint policy not configured');
    return policy;
  }

  async updateComplaintPolicy(dto: UpdateComplaintPolicyDto): Promise<UpdateComplaintPolicyDto> {
    const [policy] = await this.repo.query<UpdateComplaintPolicyDto[]>(
      `INSERT INTO complaint_policy (singleton, "procedureAr", "procedureEn", "timeframeAr", "timeframeEn")
       VALUES (true, $1, $2, $3, $4)
       ON CONFLICT (singleton) DO UPDATE SET
         "procedureAr" = EXCLUDED."procedureAr", "procedureEn" = EXCLUDED."procedureEn",
         "timeframeAr" = EXCLUDED."timeframeAr", "timeframeEn" = EXCLUDED."timeframeEn"
       RETURNING "procedureAr", "procedureEn", "timeframeAr", "timeframeEn"`,
      [dto.procedureAr.trim(), dto.procedureEn.trim(), dto.timeframeAr.trim(), dto.timeframeEn.trim()],
    );
    return policy;
  }

  async findAll(): Promise<any[]> {
    const items = await this.repo.find({
      order: { createdAt: 'DESC' },
    });
    return Promise.all(
      items.map(async (item) => {
        const user = await this.findTicketUser(item);
        return {
          ...item,
          resolvedUser: user
            ? {
                id: user.id,
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                phone: user.phone,
              }
            : null,
        };
      }),
    );
  }

  async findMine(user: any): Promise<CustomerServiceFeedback[]> {
    const userId = user?.id || user?.userId;
    const email = user?.email || null;
    const phone = user?.phone || null;

    if (!userId && !email && !phone) return [];

    const query = this.repo.createQueryBuilder('feedback');
    const clauses: string[] = [];
    const params: Record<string, string> = {};

    if (userId) {
      clauses.push('feedback.userId = :userId');
      params.userId = userId;
    }
    if (email) {
      clauses.push('(feedback.userId IS NULL AND LOWER(feedback.email) = LOWER(:email))');
      params.email = email;
    }
    if (phone) {
      clauses.push('(feedback.userId IS NULL AND feedback.phoneNumber = :phone)');
      params.phone = phone;
    }

    return query
      .where(clauses.join(' OR '), params)
      .orderBy('feedback.createdAt', 'DESC')
      .getMany();
  }

  async create(dto: CreateCustomerServiceFeedbackDto, userId?: string | null): Promise<CustomerServiceFeedback> {
    const item = this.repo.create({
      type: dto.type ?? CustomerServiceFeedbackType.INQUIRY,
      name: dto.name,
      contactMethod: dto.contactMethod,
      email: dto.contactMethod === 'email' ? dto.email : null,
      phoneNumber: dto.contactMethod === 'phone' ? dto.phoneNumber : null,
      question: dto.question,
      pagePath: dto.pagePath ?? null,
      userId: userId ?? null,
      status: CustomerServiceFeedbackStatus.NEW,
    });
    const saved = await this.repo.manager.transaction(async manager => {
      const complaint = item.type === CustomerServiceFeedbackType.COMPLAINT;
      // Serialize allocation and roll back the counters if the insert fails.
      const [numbers] = await manager.query(
        'WITH n AS (UPDATE feedback_register SET registrations=registrations+1, complaints=complaints+$1 RETURNING *) SELECT * FROM n',
        [complaint ? 1 : 0],
      );
      item.registrationNumber = numbers.registrations;
      item.complaintNumber = complaint ? numbers.complaints : null;
      return manager.save(item);
    });
    await this.notifyAdmins(
      'تذكرة خدمة عملاء جديدة',
      `${saved.name} أرسل تذكرة جديدة`,
      { ticketId: saved.id, type: 'customer_service_ticket', action: 'created' },
    ).catch(() => Logger.warn('Ticket saved but admin notification failed'));
    return saved;
  }

  private async changeTicket(id: string, change: (item: CustomerServiceFeedback) => void) {
    return this.repo.manager.transaction(async manager => {
      const item = await manager.findOne(CustomerServiceFeedback, {
        where: { id }, lock: { mode: 'pessimistic_write' },
      });
      if (!item) throw new NotFoundException('Feedback not found');
      change(item);
      if (item.status === CustomerServiceFeedbackStatus.RESOLVED && !item.closureNumber) {
        const [number] = await manager.query(
          'WITH n AS (UPDATE feedback_register SET closures=closures+1 RETURNING closures) SELECT * FROM n',
        );
        item.closureNumber = number.closures;
        item.closedAt = new Date();
      }
      return manager.save(item);
    });
  }

  async update(id: string, dto: UpdateCustomerServiceFeedbackDto) {
    return this.changeTicket(id, item => {
      if (item.status === dto.status) return;
      if (item.closureNumber) throw new ConflictException('Ticket already closed');
      if (dto.status === CustomerServiceFeedbackStatus.RESOLVED &&
          item.type === CustomerServiceFeedbackType.COMPLAINT &&
          (!item.adminReply?.trim() || item.status !== CustomerServiceFeedbackStatus.REPLIED)) {
        throw new BadRequestException('Reply to the complaint before closing it');
      }
      if (dto.status !== CustomerServiceFeedbackStatus.RESOLVED && dto.status !== CustomerServiceFeedbackStatus.NEW)
        throw new BadRequestException('Use the reply endpoint');
      item.status = dto.status;
    });
  }

  async replyAsAdmin(id: string, reply: string, adminId?: string | null): Promise<CustomerServiceFeedback> {
    if (typeof reply !== 'string' || !reply.trim()) throw new BadRequestException('Reply required');
    const saved = await this.changeTicket(id, item => {
      if (item.closureNumber) throw new ConflictException('Ticket already closed');
      item.adminReply = reply.trim();
      item.adminRepliedAt = new Date();
      item.adminRepliedById = adminId ?? null;
      item.status = CustomerServiceFeedbackStatus.REPLIED;
    });

    const ticketUser = await this.findTicketUser(saved);
    await this.notifyUser(
      ticketUser?.id,
      'تم الرد على تذكرتك',
      'ردت الإدارة على تذكرة خدمة العملاء الخاصة بك',
      { ticketId: saved.id, type: 'customer_service_ticket', action: 'admin_reply' },
    );

    return saved;
  }

  async replyAsUser(id: string, reply: string, user: any): Promise<CustomerServiceFeedback> {
    if (typeof reply !== 'string' || !reply.trim()) throw new BadRequestException('Reply required');
    const saved = await this.changeTicket(id, item => {
      const ownsTicket = item.userId
        ? item.userId === (user?.id || user?.userId)
        : (user?.email && item.email?.toLowerCase() === user.email.toLowerCase()) ||
          (user?.phone && item.phoneNumber === user.phone);
      if (!ownsTicket) throw new NotFoundException('Feedback not found');
      if (item.closureNumber) throw new ConflictException('Ticket already closed');
      item.userReply = reply.trim();
      item.userRepliedAt = new Date();
      item.status = CustomerServiceFeedbackStatus.CUSTOMER_REPLIED;
    });
    await this.notifyAdmins(
      'رد جديد من العميل',
      `${saved.name} رد على تذكرة خدمة العملاء`,
      { ticketId: saved.id, type: 'customer_service_ticket', action: 'customer_reply' },
    );
    return saved;
  }

  async remove(id: string): Promise<void> {
    const item = await this.repo.findOne({ where: { id } });
    if (!item) throw new NotFoundException('Feedback not found');
    await this.repo.remove(item);
  }
}
