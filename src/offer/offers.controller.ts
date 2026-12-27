
import {
  Controller, Get, Post, Body, Patch, Param, Delete,
  Query, ParseUUIDPipe, UseInterceptors, UploadedFiles, Request,
  UseGuards, Ip, Res
} from '@nestjs/common';
import type { Response } from 'express';
import { resolveOfferFile } from './offer-media';
import { FilesInterceptor } from '@nestjs/platform-express';
import { OffersService, type OfferActor } from './offers.service';
import { CreateOfferDto, UpdateOfferDto } from './create-offer.dto';
// remove imports
import { JwtAuthGuard } from '../common/guards/jwt.guard';
import { Departments } from '../common/decorators/departments.decorators';
import { DepartmentsGuard } from '../common/guards/departments.guard';
import { getUserFromRequest } from '../common/utils/request-user.util';
import { SkipDepartmentsGuard } from '../common/decorators/skip-departments.decorator';
import { OfferReportStatus } from './entities/offer-report.entity';
import { Public } from '../common/decorators/public.decorator';
import { SkipSubscriptionGuard } from '../common/decorators/skip-subscription.decorator';

@Controller('offers')
@UseGuards(JwtAuthGuard, DepartmentsGuard)
@Departments('properties', 'offers')
export class OffersController {
  constructor(private readonly offersService: OffersService) {}

  @Post()
  create(@Body() dto: CreateOfferDto, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.create(dto, user);
  }

  @Get()
  @Public()
  @SkipDepartmentsGuard()
  @SkipSubscriptionGuard()
  findAll(@Request() req, @Query() query) {
    const user = req.user;
    return this.offersService.findAll(user, {
      ...query,
      minPrice: query.minPrice ? Number(query.minPrice) : undefined,
      maxPrice: query.maxPrice ? Number(query.maxPrice) : undefined,
      isActive: query.isActive !== undefined ? query.isActive === 'true' : undefined,
    });
  }

  @Get('search')
  @Public()
  @SkipDepartmentsGuard()
  @SkipSubscriptionGuard()
  search(@Request() req, @Query('q') q: string) {
    return this.offersService.search(q);
  }

  @Get('my-offers')
  @UseGuards(JwtAuthGuard)
  findMyOffers(@Request() req: { user: OfferActor }) {
    const user = req.user;
    return this.offersService.findByUser(user.userId || user.id);
  }

  @Get('reports')
  findReports(@Request() req, @Query('status') status?: OfferReportStatus | 'all') {
    const user = getUserFromRequest(req);
    return this.offersService.findReports(user, status);
  }

  @Patch('reports/:reportId')
  updateReport(@Param('reportId', ParseUUIDPipe) reportId: string, @Body() body: any, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.updateReport(reportId, body, user);
  }

  @Get(':id')
  @Public()
  @SkipDepartmentsGuard()
  @SkipSubscriptionGuard()
  findOne(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    const user = req.user;
    return this.offersService.findOne(id, user);
  }

  @Post(':id/reports')
  @SkipDepartmentsGuard()
  reportOffer(@Param('id', ParseUUIDPipe) id: string, @Body() body: any, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.reportOffer(id, body, user);
  }

  @Post(':id/view')
  @Public()
  @SkipDepartmentsGuard()
  @SkipSubscriptionGuard()
  async incrementView(@Param('id', ParseUUIDPipe) id: string, @Ip() ip: string) {
    return this.offersService.incrementViewCount(id, ip);
  }

  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateOfferDto, @Request() req) {
    const user = getUserFromRequest(req);
    // Note: The service should likely check ownership if role is USER
    return this.offersService.update(id, dto, user);
  }

  @Patch(':id/status')
  updateStatus(@Param('id', ParseUUIDPipe) id: string, @Body('status') status: string, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.updateStatus(id, status, user);
  }

  @Patch(':id/active')
  setActive(@Param('id', ParseUUIDPipe) id: string, @Body('isActive') isActive: boolean, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.setActive(id, isActive, user);
  }

  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.remove(id, user); // Soft delete
  }

  @Delete(':id/hard')
  delete(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.delete(id, user); // Hard delete
  }

  @Get(':id/media/:name')
  @Public()
  @SkipDepartmentsGuard()
  @SkipSubscriptionGuard()
  async media(@Param('id', ParseUUIDPipe) id: string, @Param('name') name: string, @Request() req: { user?: OfferActor }, @Res() res: Response) {
    const offer = await this.offersService.findOne(id, req.user);
    res.sendFile(resolveOfferFile(offer, name), { headers: { 'Cache-Control': 'private, no-store' } });
  }

  @Post(':id/upload/media')
  @UseInterceptors(FilesInterceptor('files', 10, { limits: { fileSize: 10 * 1024 * 1024 } }))
  async uploadMedia(@Param('id', ParseUUIDPipe) id: string, @UploadedFiles() files: Express.Multer.File[], @Request() req: { user: OfferActor }) {
    return this.offersService.addMedia(id, files, 'mediaFiles', req.user);
  }

  @Post(':id/upload/3d-videos')
  @UseInterceptors(FilesInterceptor('videos', 5, { limits: { fileSize: 25 * 1024 * 1024 } }))
  async upload3DVideos(@Param('id', ParseUUIDPipe) id: string, @UploadedFiles() files: Express.Multer.File[], @Request() req: { user: OfferActor }) {
    return this.offersService.addMedia(id, files, 'threeDVideos', req.user);
  }

  @Post(':id/purchase')
  async createPurchase(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.createPurchaseRequest(id, user);
  }

  @Post(':id/visit')
  async createVisit(@Param('id', ParseUUIDPipe) id: string, @Body() body: any, @Request() req) {
    const user = getUserFromRequest(req);
    return this.offersService.createVisitRequest(id, user, body);
  }
}
