import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProfileController } from './profile.controller';
import { MyController } from './my.controller';
import { WatchlistController } from './watchlist.controller';
import { ProfileService } from './profile.service';
import { GovernanceService } from '../governance/governance.service';

@Module({
  imports: [AuthModule],
  controllers: [ProfileController, MyController, WatchlistController],
  providers: [ProfileService, GovernanceService],
})
export class ProfileModule {}
