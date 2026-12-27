import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Offer } from './offer-entity';
import { storeOfferFiles, type MediaField } from './offer-media';
import { CreateOfferDto, UpdateOfferDto } from './create-offer.dto';
import { departmentAccess, deniedDepartment, isPropertyAccount } from '../service/department-access';
import { Role, User } from '../user/user-entity';
import { PurchaseRequest, PurchaseRequestStatus } from './entities/purchase-request.entity';
import { VisitRequest, VisitStatus, VisitType } from './entities/visit-request.entity';
import { Invoice, InvoiceStatus } from '../financial/entities/invoice.entity';
import { SettingsService } from '../settings/settings.service';

import { OfferView } from './entities/offer-view.entity';
import { OfferReport, OfferReportStatus } from './entities/offer-report.entity';

export type OfferActor = User & { userId?: string; sub?: string };
type OfferFilters = {
  status?: string;
  city?: string;
  propertyType?: string;
  minPrice?: number;
  maxPrice?: number;
  isActive?: boolean;
};

const PUBLIC_STATUSES = ['published', 'active'];
const PUBLIC_FIELDS = [
  'id', 'propertyType', 'length', 'width', 'area', 'propertyAge', 'direction', 'price',
  'city', 'neighborhood', 'streetWidth', 'deedType', 'propertyCondition', 'rooms', 'bathrooms',
  'livingRooms', 'kitchens', 'floors', 'apartments', 'hasMaidRoom', 'hasRoof', 'hasExternalAnnex',
  'buildingArea', 'hasGarage', 'hasPool', 'hasElevator', 'furnitureStatus', 'additionalNotes',
  'mediaFiles', 'threeDVideos', 'video3d', 'locationUrl', 'dealType', 'mainCategory', 'status',
  'views', 'isActive', 'userId', 'createdAt', 'updatedAt',
] satisfies (keyof Offer)[];

@Injectable()
export class OffersService {
  constructor(
    @InjectRepository(Offer)
    private readonly offersRepository: Repository<Offer>,
    @InjectRepository(PurchaseRequest)
    private readonly purchaseRequestRepository: Repository<PurchaseRequest>,
    @InjectRepository(VisitRequest)
    private readonly visitRequestRepository: Repository<VisitRequest>,
    @InjectRepository(Invoice)
    private readonly invoiceRepository: Repository<Invoice>,
    @InjectRepository(OfferView)
    private readonly offerViewRepository: Repository<OfferView>,
    @InjectRepository(OfferReport)
    private readonly offerReportRepository: Repository<OfferReport>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly settingsService: SettingsService,
  ) {}

  private async getOwnerIds(ownerId: string): Promise<string[]> {
    const user = await this.userRepository.findOne({ where: { id: ownerId }, select: { role: true } });
    if (!user) return [ownerId];
    
    // Use Role.MANGER from user-entity
    if (user.role === Role.MANGER) {
        const subUsers = await this.userRepository.find({ where: { parentId: ownerId }, select: { id: true } });
        return [ownerId, ...subUsers.map(u => u.id)];
    }
    
    return [ownerId];
  }

  // ✅ Increment view count by IP
  async incrementViewCount(offerId: string, ip: string): Promise<void> {
    if (!await this.publicOffers().andWhere('offer.id = :offerId', { offerId }).getExists()) {
      throw new NotFoundException('Offer not found');
    }
    // Check if this IP has already viewed this offer in the last 24 hours
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    
    const existingView = await this.offerViewRepository.createQueryBuilder('view')
      .where('view.offerId = :offerId', { offerId })
      .andWhere('view.ip = :ip', { ip })
      .andWhere('view.createdAt >= :twentyFourHoursAgo', { twentyFourHoursAgo })
      .getOne();

    if (!existingView) {
      // Create new view record
      const newView = this.offerViewRepository.create({ offerId, ip });
      await this.offerViewRepository.save(newView);

      // Increment offer views count
      await this.offersRepository.increment({ id: offerId }, 'views', 1);
    }
  }


  private assertCanWrite(user: User) {
    if (user.role === Role.ADMIN) return;
    const permissions: unknown = user.departmentPermissions;
    const readOnly = deniedDepartment(user, 'offers') || (permissions && typeof permissions === 'object'
      && 'offers' in permissions && permissions.offers === 'view');
    if (readOnly || !(isPropertyAccount(user.role) || departmentAccess(user, 'offers', true)
      || departmentAccess(user, 'properties', true))) {
      throw new ForbiddenException('Offer management permission required');
    }
  }

  private assertStatusChange(offer: Offer, status: string, user: User) {
    if (user.role === Role.ADMIN || offer.status === status) return;
    if (!offer.isActive || !['draft', ...PUBLIC_STATUSES].includes(offer.status)) {
      throw new ForbiddenException('Only admins can restore this offer');
    }
  }

  private publicOffers() {
    return this.offersRepository.createQueryBuilder('offer')
      .select(PUBLIC_FIELDS.map(field => 'offer.' + field))
      .leftJoin('offer.user', 'seller')
      .addSelect(['seller.id', 'seller.firstName', 'seller.lastName', 'seller.role',
        'seller.profileImage', 'seller.nafathVerifiedAt'])
      .where('offer.isActive = TRUE')
      .andWhere('offer.status IN (:...published)', { published: PUBLIC_STATUSES });
  }

  async create(dto: CreateOfferDto, user: OfferActor): Promise<Offer> {
    this.assertCanWrite(user);
    const targetUserId = user.role === Role.ADMIN ? dto.userId : user.sub || user.userId || user.id;
    if (!targetUserId && user.role !== Role.ADMIN) throw new ForbiddenException('Authentication required');

    const offer = this.offersRepository.create({
      ...dto,
      userId: targetUserId,
      department: user.role === Role.ADMIN ? dto.department ?? null
        : user.departments?.find((name: string) => ['properties', 'offers'].includes(name)) ?? null,
      isActive: true,
    });
    return this.offersRepository.save(offer);
  }

  // Public browsing and admin moderation
  async findAll(user: OfferActor | undefined, filters?: OfferFilters): Promise<Offer[]> {
    // Public clients, including the map, request active listings. The admin grid needs all states.
    const query = user?.role === Role.ADMIN && filters?.isActive !== true
      ? this.offersRepository.createQueryBuilder('offer')
      : this.publicOffers();

    if (filters?.status) query.andWhere('offer.status = :status', { status: filters.status });
    if (filters?.propertyType) query.andWhere('offer.propertyType = :propertyType', { propertyType: filters.propertyType });
    if (filters?.city) query.andWhere('offer.city = :city', { city: filters.city });
    if (filters?.minPrice) query.andWhere('offer.price >= :minPrice', { minPrice: filters.minPrice });
    if (filters?.maxPrice) query.andWhere('offer.price <= :maxPrice', { maxPrice: filters.maxPrice });
    if (filters?.isActive !== undefined) query.andWhere('offer.isActive = :isActive', { isActive: filters.isActive });

    return query.orderBy('offer.createdAt', 'DESC').getMany();
  }

  async findOne(id: string, user: OfferActor | undefined): Promise<Offer> {
    const detail = this.publicOffers().andWhere('offer.id = :id', { id });
    if (user?.id || user?.userId) detail.addSelect(['seller.phone', 'seller.email']);
    const published = await detail.getOne();
    if (published) return published;
    const requesterId = user?.userId || user?.id || user?.sub;
    if (user && (requesterId || user.role === Role.ADMIN)) {
      const query = this.offersRepository.createQueryBuilder('offer').where('offer.id = :id', { id });
      if (user.role !== Role.ADMIN && requesterId) {
        query.andWhere('offer.userId IN (:...ownerIds)', { ownerIds: await this.getOwnerIds(requesterId) });
      }
      const own = await query.getOne();
      if (own) return own;
    }
    throw new NotFoundException('Offer not found');
  }

  private async findOwnedOrManaged(id: string, user: OfferActor): Promise<Offer> {
    this.assertCanWrite(user);
    const offer = await this.offersRepository.findOne({ where: { id }, loadEagerRelations: false });
    if (!offer) throw new NotFoundException('Offer not found');
    if (user?.role === Role.ADMIN) return offer;

    const requesterId = user?.sub || user?.userId || user?.id;
    if (!requesterId) throw new ForbiddenException('Authentication required');
    const ownerIds = await this.getOwnerIds(requesterId);
    if (!offer.userId || !ownerIds.includes(offer.userId)) {
      throw new ForbiddenException('You are not allowed to modify this offer');
    }
    return offer;
  }

  // ✅ Update offer
  async update(id: string, dto: UpdateOfferDto, user: OfferActor): Promise<Offer> {
    const offer = await this.findOwnedOrManaged(id, user);
    if (user.role !== Role.ADMIN && (dto.userId !== undefined || dto.department !== undefined)) {
      throw new ForbiddenException('Only admins can reassign an offer');
    }
    if (dto.status !== undefined) this.assertStatusChange(offer, dto.status, user);
    Object.assign(offer, dto);
    return this.offersRepository.save(offer);
  }

  // ✅ Soft delete
  async remove(id: string, user: OfferActor): Promise<Offer> {
    const offer = await this.findOwnedOrManaged(id, user);
    offer.isActive = false;
    return this.offersRepository.save(offer);
  }

  // ✅ Toggle active (admin)
  async setActive(id: string, isActive: boolean, user: OfferActor): Promise<Offer> {
    const offer = await this.findOwnedOrManaged(id, user);
    if (user?.role !== Role.ADMIN) {
      throw new ForbiddenException('Only admins can change offer visibility');
    }
    offer.isActive = !!isActive;
    return this.offersRepository.save(offer);
  }

  // ✅ Hard delete
  async delete(id: string, user: OfferActor): Promise<void> {
    const offer = await this.findOwnedOrManaged(id, user);
    await this.offersRepository.delete(offer.id);
  }

  async addMedia(id: string, files: Express.Multer.File[], field: MediaField, user: User): Promise<Offer> {
    const offer = await this.findOwnedOrManaged(id, user);
    const urls = await storeOfferFiles(id, files, field);
    // Do not write a stale status or visibility flag back after a long upload.
    await this.offersRepository.update(id, { [field]: [...(offer[field] || []), ...urls] });
    return this.findOwnedOrManaged(id, user);
  }

  // ✅ Update status
  async updateStatus(id: string, status: string, user: OfferActor): Promise<Offer> {
    const offer = await this.findOwnedOrManaged(id, user);
    this.assertStatusChange(offer, status, user);
    offer.status = status;
    return this.offersRepository.save(offer);
  }

  // ✅ Search offers
  async search(searchTerm: string): Promise<Offer[]> {
    const query = this.publicOffers()
      .andWhere('(offer.city ILIKE :term OR offer.neighborhood ILIKE :term OR offer.propertyType ILIKE :term)',
        { term: `%${searchTerm}%` });

    return query.orderBy('offer.createdAt', 'DESC').getMany();
  }

  // ✅ Find offers by user
  async findByUser(userId: string): Promise<Offer[]> {
    if (!userId) throw new ForbiddenException('Authentication required');
    return this.offersRepository.find({ where: { userId }, loadEagerRelations: false, order: { createdAt: 'DESC' } });
  }

  async reportOffer(offerId: string, body: { reason?: string; message?: string }, user: any): Promise<OfferReport> {
    const offer = await this.findOne(offerId, user);
    const reason = String(body?.reason || '').trim();
    if (!reason) {
      throw new ForbiddenException('Report reason is required');
    }

    const report = this.offerReportRepository.create({
      offerId: offer.id,
      reporterId: user.userId || user.id || user.sub || null,
      reason,
      message: body?.message ? String(body.message).trim() : null,
      status: OfferReportStatus.PENDING,
    });

    return this.offerReportRepository.save(report);
  }

  async findReports(user: any, status?: OfferReportStatus | 'all'): Promise<OfferReport[]> {
    if (user?.role !== Role.ADMIN) {
      throw new ForbiddenException('Only admins can view offer reports');
    }

    const where = status && status !== 'all' ? { status: status as OfferReportStatus } : {};
    return this.offerReportRepository.find({
      where,
      order: { createdAt: 'DESC' },
    });
  }

  async updateReport(
    reportId: string,
    body: { status?: OfferReportStatus; adminNote?: string; stopOffer?: boolean },
    user: any,
  ): Promise<OfferReport> {
    if (user?.role !== Role.ADMIN) {
      throw new ForbiddenException('Only admins can update offer reports');
    }

    const report = await this.offerReportRepository.findOne({ where: { id: reportId } });
    if (!report) throw new NotFoundException('Offer report not found');

    if (body?.status) report.status = body.status;
    if (body?.adminNote !== undefined) report.adminNote = body.adminNote || null;
    report.handledById = user.userId || user.id || user.sub || null;

    if (body?.stopOffer) {
      const offer = await this.offersRepository.findOne({ where: { id: report.offerId } });
      if (offer) {
        offer.status = 'paused';
        offer.isActive = false;
        await this.offersRepository.save(offer);
      }
      report.status = OfferReportStatus.RESOLVED;
    }

    return this.offerReportRepository.save(report);
  }

  // ✅ Create Purchase Request
  async createPurchaseRequest(offerId: string, user: any): Promise<any> {
    const offer = await this.publicOffers().andWhere('offer.id = :offerId', { offerId }).getOne();
    if (!offer) throw new NotFoundException('Offer not found');

    // 1. Create Purchase Request
    const purchaseRequest = this.purchaseRequestRepository.create({
      offerId: offer.id,
      userId: user.id, // Assuming user.id exists, verify if it's user.userId based on create method
      status: PurchaseRequestStatus.PENDING,
    });
    await this.purchaseRequestRepository.save(purchaseRequest);

    // 2. Update Property Status
    offer.status = 'pending';
    await this.offersRepository.save(offer);

    // 3. Create Draft Invoice
    const price = Number(offer.price);
    const serviceFeePercentage = await this.settingsService.getPurchaseServiceFee();
    const taxPercentage = await this.settingsService.getTaxPercentage();

    const websiteFee = price * (serviceFeePercentage / 100);
    const tax = websiteFee * (taxPercentage / 100);
    const total = price + websiteFee + tax;

    const invoice = this.invoiceRepository.create({
      userId: user.id,
      amount: price,
      serviceFee: websiteFee,
      tax: tax,
      total: total,
      status: InvoiceStatus.DRAFT,
      description: `Purchase of property: ${offer.propertyType} in ${offer.city}`,
      referenceType: 'purchase_request',
      referenceId: purchaseRequest.id,
    });
    await this.invoiceRepository.save(invoice);

    return { purchaseRequest, invoice };
  }

  // ✅ Create Visit Request
  async createVisitRequest(offerId: string, user: any, body: any): Promise<any> {
     const offer = await this.findOne(offerId, user);
     const { visitType, selectedServices, visitDate } = body;

     // 1. Create Visit Request
     const visitRequest = this.visitRequestRepository.create({
       offerId: offer.id,
       userId: user.id,
       visitType,
       selectedServices: visitType === VisitType.AGENT ? selectedServices : null,
       visitDate: visitType === VisitType.SELF ? visitDate : null,
       status: VisitStatus.PENDING,
     });
     await this.visitRequestRepository.save(visitRequest);

     // 2. Create Invoice if Agent Visit
     let invoice: Invoice | null = null;
     if (visitType === VisitType.AGENT) {
       const serviceFee = 100; // Example base fee
       const websiteFee = 50; 
       const total = serviceFee + websiteFee;

       invoice = this.invoiceRepository.create({
         userId: user.id,
         amount: 0, // No property amount
         serviceFee: total,
         tax: total * 0.15,
         total: total * 1.15,
         status: InvoiceStatus.UNPAID,
         description: `Agent Visit Request for: ${offer.propertyType}`,
         referenceType: 'visit_request',
         referenceId: visitRequest.id,
       });
       await this.invoiceRepository.save(invoice);
     }

     return { visitRequest, invoice };
  }
}
