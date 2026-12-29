import { Module } from '@nestjs/common';
import { ImpactEventController } from './impact-event.controller';
import { ImpactEventService } from './impact-event.service';
import { ImpactProjectController } from './impact-project.controller';
import { ImpactProjectService } from './impact-project.service';

@Module({
  controllers: [ImpactEventController, ImpactProjectController],
  providers: [ImpactEventService, ImpactProjectService],
  exports: [ImpactEventService, ImpactProjectService],
})
export class ImpactModule {}
