import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { ApiClientsService } from './api-clients.service';
import { ArtmetroAdminService } from './artmetro-admin.service';
import { BackOfficeService } from './back-office.service';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';
import { EvidenceController, ApiClientController, PartnerController, DomainEventController, SdgClaimImpactController } from './misc.controller';
import { ArtifactLegacyController, ArtmetroRouteLegacyController } from './artmetro-legacy.controller';
import { AuctionModule } from '../auction/auction.module';

@Module({
  imports: [AuctionModule],
  controllers: [AdminController, OpsController, EvidenceController, ApiClientController, PartnerController, DomainEventController, SdgClaimImpactController, ArtifactLegacyController, ArtmetroRouteLegacyController],
  providers: [AdminService, OpsService, BackOfficeService, ApiClientsService, ArtmetroAdminService],
})
export class AdminModule {}
