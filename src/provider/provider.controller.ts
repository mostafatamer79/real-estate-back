import { Public } from "../common/decorators/public.decorator";
import { AllowUnverified } from "../common/decorators/allow-unverified.decorator";
import {
  CreateProviderInvitationDto,
  ProviderActivationInvoiceDto,
  ProviderApplicationDto,
  ProviderReviewDto,
  ProviderOfferDto,
  ProviderControlsDto,
  ProviderAccountActionDto,
} from "./provider.dto";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Request,
} from "@nestjs/common";
import { Roles } from "../common/decorators/roles.decorators";
import { Role } from "../user/user-entity";
import { SkipSubscriptionGuard } from "../common/decorators/skip-subscription.decorator";
import { ProviderService } from "./provider.service";

interface ProviderActorRequest {
  user: {
    id: string;
    role: Role;
    departments?: unknown[];
    departmentPermissions?: Record<string, unknown>;
  };
}

const pageNumber = (page?: string) =>
  Math.max(1, Math.min(10000, Math.floor(Number(page) || 1)));

@SkipSubscriptionGuard()
@Controller("service-providers")
export class ProviderController {
  constructor(private readonly providers: ProviderService) {}

  @Post("invitations")
  @Roles([Role.ADMIN])
  createInvitation(
    @Request() req: ProviderActorRequest,
    @Body() input: CreateProviderInvitationDto,
  ) {
    return this.providers.createInvitation(req.user.id, input);
  }

  @Get("invitations")
  @Roles([Role.ADMIN])
  listInvitations(@Query("page") page?: string) {
    return this.providers.listInvitations(pageNumber(page));
  }

  @Post("invitations/:id/resend")
  @Roles([Role.ADMIN])
  resendInvitation(
    @Param("id", ParseUUIDPipe) id: string,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.resendInvitation(id, req.user.id);
  }

  @Public()
  @Get("invitations/validate")
  validateInvitation(@Query("token") token?: string) {
    return this.providers.validateInvitation(token);
  }

  @Public()
  @Get("registration-fields")
  registrationFields() {
    return this.providers.registrationFields();
  }

  @Put("registration-fields")
  @Roles([Role.ADMIN])
  saveRegistrationFields(@Body() body: { items: unknown }) {
    return this.providers.saveRegistrationFields(body?.items);
  }

  @Public()
  @Get("specializations")
  specializations() {
    return this.providers.specializations();
  }

  @Put("specializations")
  @Roles([Role.ADMIN])
  saveSpecializations(@Body() body: { items: unknown }) {
    return this.providers.saveSpecializations(body?.items);
  }

  @Get("department-members")
  departmentMembers(
    @Query("destination") destination: string,
    @Query("page") page: string | undefined,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.departmentMembers(
      destination,
      pageNumber(page),
      req.user,
    );
  }

  @Post(":id/notice")
  @Roles([Role.ADMIN])
  notice(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: { message: unknown },
  ) {
    return this.providers.sendNotice(id, input?.message);
  }

  @Put(":id/account")
  @Roles([Role.ADMIN])
  accountAction(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: ProviderAccountActionDto,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.accountAction(
      id,
      input.action,
      req.user.id,
      input.note,
    );
  }

  @Get("me")
  mine(@Request() req: ProviderActorRequest) {
    return this.providers.mine(req.user.id);
  }

  @AllowUnverified()
  @Post("apply")
  apply(
    @Request() req: ProviderActorRequest,
    @Body() input: ProviderApplicationDto,
  ) {
    return this.providers.apply(req.user.id, input);
  }

  @Get("my-requests")
  myRequests(
    @Request() req: ProviderActorRequest,
    @Query("page") page?: string,
  ) {
    return this.providers.myRequests(req.user.id, pageNumber(page));
  }

  @Get("opportunities")
  opportunities(
    @Request() req: ProviderActorRequest,
    @Query("page") page?: string,
    @Query("category") category?: string,
    @Query("service") service?: string,
    @Query("scope") scope?: string,
  ) {
    if (
      (category !== undefined &&
        (typeof category !== "string" || category.length > 80)) ||
      (service !== undefined &&
        (typeof service !== "string" || service.length > 500)) ||
      (scope !== undefined &&
        !["services", "marketing", "legal"].includes(scope))
    ) {
      throw new BadRequestException("Invalid service filter");
    }
    return this.providers.opportunities(req.user.id, pageNumber(page), {
      category,
      service,
      scope,
    });
  }

  @Get("controls")
  @Roles([Role.ADMIN])
  controls() {
    return this.providers.getControls();
  }

  @Put("controls")
  @Roles([Role.ADMIN])
  saveControls(@Body() input: ProviderControlsDto) {
    return this.providers.saveControls(input);
  }

  @Get()
  @Roles([Role.ADMIN])
  list(@Query("page") page?: string) {
    return this.providers.list(pageNumber(page));
  }

  @Put(":id/review")
  @Roles([Role.ADMIN])
  review(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: ProviderReviewDto,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.review(id, input, req.user.id);
  }

  @Post(":id/activation-invoice")
  @Roles([Role.ADMIN])
  issueActivationInvoice(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: ProviderActivationInvoiceDto,
  ) {
    return this.providers.issueActivationInvoice(id, input);
  }

  @Post("requests/:id/offers")
  offer(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: ProviderOfferDto,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.offer(id, req.user.id, input);
  }

  @Get("requests/:id/offers")
  offers(
    @Param("id", ParseUUIDPipe) id: string,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.offers(id, req.user);
  }

  @Put("requests/:id/assign/:providerId")
  @Roles([Role.ADMIN])
  assign(
    @Param("id", ParseUUIDPipe) id: string,
    @Param("providerId", ParseUUIDPipe) providerId: string,
  ) {
    return this.providers.assign(id, providerId);
  }

  @Get("requests/:id/contact")
  contact(
    @Param("id", ParseUUIDPipe) id: string,
    @Request() req: ProviderActorRequest,
  ) {
    return this.providers.contact(id, req.user.id);
  }
}
