import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { ApiClientsService } from './api-clients.service';
import { ArtmetroAdminService } from './artmetro-admin.service';
import { BackOfficeService } from './back-office.service';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';
import { EvidenceController, ApiClientController, PartnerController, DomainEventController } from './misc.controller';
import { PanelController } from './panel.controller';
import { PanelService } from './panel.service';
import { AuctionModule } from '../auction/auction.module';

@Module({
  imports: [AuctionModule],
  controllers: [AdminController, PanelController, OpsController, EvidenceController, ApiClientController, PartnerController, DomainEventController],
  providers: [AdminService, PanelService, OpsService, BackOfficeService, ApiClientsService, ArtmetroAdminService],
})
export class AdminModule {}
