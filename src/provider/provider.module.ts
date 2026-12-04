import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { User } from "../user/user-entity";
import { ServiceRequest } from "../service/service-request.entity";
import { Invoice } from "../financial/entities/invoice.entity";
import { SettingsModule } from "../settings/settings.module";
import { NotificationModule } from "../notification/notification.module";
import { MailModule } from "../mail/mail.module";
import { ProviderInvitation } from "./entities/provider-invitation.entity";
import { ProviderService } from "./provider.service";
import { ProviderController } from "./provider.controller";
import { ProviderInvitationsService } from "./provider-invitations.service";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      ServiceRequest,
      Invoice,
      ProviderInvitation,
    ]),
    SettingsModule,
    NotificationModule,
    MailModule,
  ],
  controllers: [ProviderController],
  providers: [ProviderService, ProviderInvitationsService],
})
export class ProviderModule {}
