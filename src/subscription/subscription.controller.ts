import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Request,
  Query,
  ForbiddenException,
} from '@nestjs/common';
import { SubscriptionService } from './subscription.service';
import {
  CreateSubscriptionDto,
  UpdateSubscriptionDto,
  CancelSubscriptionDto,
} from './dto/create-subscription.dto';
import { JwtAuthGuard } from '../common/guards/jwt.guard';
import { SkipSubscriptionGuard } from '../common/decorators/skip-subscription.decorator';

@SkipSubscriptionGuard()
@Controller('subscriptions')
@UseGuards(JwtAuthGuard)
export class SubscriptionController {
  constructor(private readonly subscriptionService: SubscriptionService) {}

  @Post()
  async create(@Request() req, @Body() createSubscriptionDto: CreateSubscriptionDto) {
    const userId = (req.user.role === 'admin' && createSubscriptionDto.userId) 
      ? createSubscriptionDto.userId 
      : req.user.userId;
      
    return await this.subscriptionService.create(
      userId,
      createSubscriptionDto,
      req.user.role === 'admin',
    );
  }

  @Get('my')
  async getMySubscriptions(@Request() req) {
    return await this.subscriptionService.findMySubscriptions(req.user.userId);
  }

  @Get('my/active')
  async getMyActiveSubscriptions(@Request() req) {
    return await this.subscriptionService.findActiveSubscriptions(req.user.userId);
  }

  @Get('status')
  async getStatus(@Request() req, @Query('userId') userId?: string) {
    // Super-admin can check any user's status; otherwise use own ID
    const targetId = (req.user.role === 'admin' && userId) ? userId : req.user.userId;
    return await this.subscriptionService.getSubscriptionStatus(targetId);
  }

  @Get('eligible-departments')
  async eligibleDepartments(@Request() req, @Query('userId') userId?: string) {
    const target = req.user.role === 'admin' && userId ? userId : req.user.userId;
    return this.subscriptionService.eligibleDepartments(target);
  }

  @Get('department-pricing')
  async getDepartmentPricing() {
    return await this.subscriptionService.getDepartmentPricing();
  }

  @Put('department-pricing')
  async updateDepartmentPricing(@Request() req, @Body() body: any) {
    if (req.user.role !== 'admin') {
      throw new ForbiddenException('Forbidden');
    }
    return await this.subscriptionService.updateDepartmentPricing(body);
  }

  @Get('property/:propertyId')
  async getByProperty(@Param('propertyId') propertyId: string, @Request() req) {
    return await this.subscriptionService.getSubscriptionsByProperty(propertyId, req.user);
  }

  @Get('unit/:unitId')
  async getByUnit(@Param('unitId') unitId: string, @Request() req) {
    return await this.subscriptionService.getSubscriptionsByUnit(unitId, req.user);
  }

  @Get()
  async findAll(@Request() req) {
    // Admin can see all, users see only their own
    const userId = req.user.role === 'admin' ? undefined : req.user.userId;
    return await this.subscriptionService.findAll(userId);
  }

  @Delete(':id/hard')
  async hardDelete(@Param('id') id: string, @Request() req) {
    await this.subscriptionService.hardDelete(id, req.user.role === 'admin');
    return { success: true };
  }

  @Get(':id')
  async findOne(@Param('id') id: string, @Request() req) {
    return await this.subscriptionService.findOneForUser(id, req.user);
  }

  @Put(':id')
  async update(
    @Param('id') id: string,
    @Request() req,
    @Body() updateSubscriptionDto: UpdateSubscriptionDto,
  ) {
    return await this.subscriptionService.update(
      id,
      req.user.userId,
      updateSubscriptionDto,
      req.user.role === 'admin',
    );
  }

  @Delete(':id')
  async cancel(
    @Param('id') id: string,
    @Request() req,
    @Body() cancelSubscriptionDto: CancelSubscriptionDto,
  ) {
    return await this.subscriptionService.cancel(
      id,
      req.user.userId,
      cancelSubscriptionDto,
      req.user.role === 'admin',
    );
  }

  @Post(':id/activate')
  async activate(
    @Param('id') id: string,
    @Request() req,
    @Body() body: { paymentMethod?: string },
  ) {
    return await this.subscriptionService.activate(
      id,
      req.user.userId,
      body?.paymentMethod as any,
      req.user.role === 'admin',
    );
  }
}
